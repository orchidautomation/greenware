import { refuseAdvice, splitAdvice } from "./advice.ts";
import { writeArtifact } from "./artifacts.ts";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readJson, writeAtomic, writeJson } from "./fsutil.ts";
import { refuseSecrets, shownBack, type Vouched } from "./secrets.ts";
import { addressRule, sameCommand, hidingAddresses, refuseAddresses } from "./kept-addresses.ts";
import { asksAfresh, keepAnswers, keptChanges, loadKept, settledAsKept } from "./kept.ts";
import { type Factory, FactoryError } from "./factory.ts";
import { appendEvent, assertNotRetired, listPlays, loadPlay, type PlayRef, playDir, readEvents, refString, savePlay, setStatus } from "./play.ts";
import { isHeld } from "./hold.ts";
import { pipelineFor } from "./pipeline.ts";
import { classifyReply, isPlaceholder, linesOf, oneLine, quoteArg, rejectNumberedBlank, rejectPlaceholder, rulingAnswers } from "./reasons.ts";
import { type PlayEvent, type PlayState, type Question, QuestionsFile } from "./schemas.ts";
import { nowIso } from "./fsutil.ts";
import { PlayBusyError, withPlayLease } from "./lease.ts";
import { loginCommand, pendingWait, waiterAlive } from "./wait-out.ts";
import { goOnWords, type TypedFlag } from "./typed-flags.ts";
import { standingAnswers, standingFor, standingLine } from "./standing-answers.ts";

export function questionsPath(f: Factory, ref: PlayRef): string {
  return join(playDir(f, ref), "questions.json");
}

/**
 * The play's questions, with every settled one as gw saved it (kept.ts), whatever a run that was cut short left in the
 * file: what a person reads, what an answer goes to and what the prints are made of is one and the same.
 */
export function loadQuestions(f: Factory, ref: PlayRef): QuestionsFile | null {
  const p = questionsPath(f, ref);
  const q = existsSync(p) ? readJson(p, QuestionsFile) : null;
  const kept = q && loadKept(playDir(f, ref));
  return q && kept && !asksAfresh(loadPlay(f, ref)) ? { ...q, questions: settledAsKept(playDir(f, ref), kept) } : q;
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

const shownPath = (f: Factory, ref: PlayRef) => join(playDir(f, ref), ".greenware", "shown.json");

/**
 * The questions as gw last showed them, by id. `reread` is set when the idea is sent back to be read again: "reading"
 * until Clarify has asked again, so no answer is taken, then "asked" until every question has been shown. The file
 * stays on this computer, so the play's events say which of the two it is, and whether there was one when it's missing.
 */
interface Shown { reread?: "reading" | "asked"; questions: Record<string, string> }

/** A question as it was asked: its text and its default, since `-` takes the default. */
export function questionPrint(q: Pick<Question, "question" | "default">): string {
  return createHash("sha256").update(JSON.stringify([oneLine(q.question), oneLine(q.default)])).digest("hex").slice(0, 10);
}

/**
 * Every question of the play as it now reads, as one print: what a person or an agent read them all from. Answering one
 * doesn't change it, and a new wording, default or question does.
 */
export function questionsPrint(q: QuestionsFile | null): string | null {
  return q?.questions.length ? createHash("sha256").update(JSON.stringify(q.questions.map((x) => [x.id, questionPrint(x)]))).digest("hex").slice(0, 10) : null;
}

/** Whether an event sends the idea back to be read again: from there on Clarify may ask something else under the same numbers. */
const readsAgain = ({ type, data }: PlayEvent): boolean =>
  type === "note" ? data.readingCorrected !== undefined || data.retryFrom === "decompose" || data.retryFrom === "clarify" : type === "gate.decided" && data.decision === "rejected" && data.to === "decompose";

/**
 * ` --expect <print>` for a command that takes defaults or answers on a gate's comment, once this play's idea was read
 * again: two windows can then show different questions, and only the print says which ones an answer was read from. `q` are the
 * questions the view shows, so the print is never of newer ones.
 * "" for a play whose idea was read once. Only for a command printed beside the questions, never in place of them.
 */
export function expectFlag(f: Factory, ref: PlayRef, q = loadQuestions(f, ref)): string {
  const print = questionsPrint(q);
  return print && readEvents(f, ref).some(readsAgain) ? ` --expect ${print}` : "";
}

/** Which questions a decision's answers were read from. `named`: the person or agent said so (--expect), so what this computer showed doesn't matter. */
export interface ReadFrom { print: string | null; named?: boolean }

/** Where the last new reading of the idea stands, from the play's events. Undefined when there was none, or when nothing is being read. */
function rereadSince(f: Factory, ref: PlayRef): Shown["reread"] {
  let reread: Shown["reread"];
  for (const e of readEvents(f, ref)) {
    const { type, stage, data } = e;
    if (readsAgain(e)) reread = "reading";
    else if (reread && type === "stage.ended" && stage === "clarify" && ["success", "needs_clarification"].includes(String(data.outcome))) reread = "asked";
  }
  if (reread !== "reading") return reread;
  // Past Clarify the play asks nothing now: its kind has no Clarify, or a decision was cut short before the play moved.
  const { stage, status } = loadPlay(f, ref);
  return stage === "decompose" || (stage === "clarify" && status !== "waiting_human") ? "reading" : undefined;
}

/** What was shown, or null when gw never showed this play's questions and its idea was read once. A file that can't be read vouches for nothing. */
function loadShown(f: Factory, ref: PlayRef): Shown | null {
  const p = shownPath(f, ref);
  if (!existsSync(p)) {
    const reread = rereadSince(f, ref);
    return reread ? { reread, questions: {} } : null;
  }
  try {
    const x = JSON.parse(readFileSync(p, "utf8")) as Partial<Shown>;
    const reread = x.reread === "reading" ? rereadSince(f, ref) : x.reread === "asked" ? x.reread : undefined;
    return { ...(reread ? { reread } : {}), questions: x.questions && typeof x.questions === "object" ? x.questions : {} };
  } catch {
    return { reread: rereadSince(f, ref) ?? "asked", questions: {} };
  }
}

/**
 * These questions were just put in front of a person, as they now read (`gw questions`, `gw show`, the popup, the board's
 * answer box): an answer applies to them and to no later wording. A stage's agent reading them shows nobody anything.
 */
export function markShown(f: Factory, ref: PlayRef, asked: readonly Question[]): void {
  if (!asked.length || inStage()) return;
  const was = loadShown(f, ref);
  const questions = { ...was?.questions, ...Object.fromEntries(asked.map((x) => [x.id, questionPrint(x)])) };
  const unseen = was?.reread === "reading" || (was?.reread && (loadQuestions(f, ref)?.questions ?? []).some((x) => questions[x.id] !== questionPrint(x)));
  const now: Shown = { ...(unseen ? { reread: was!.reread } : {}), questions };
  if (JSON.stringify(now) === JSON.stringify(was)) return;
  try {
    writeJson(shownPath(f, ref), now);
  } catch {
    // Reading a play works where nothing can be written; an answer there then asks for the question to be read again.
  }
}

/** The idea is read again, so Clarify may ask something else under the same numbers: nothing it asks counts as seen yet. */
export function questionsMayChange(f: Factory, ref: PlayRef): void {
  writeJson(shownPath(f, ref), { reread: "reading", questions: loadShown(f, ref)?.questions ?? {} } satisfies Shown);
}

/** What to do instead of answering while the idea is read again, or null. The questions on disk are the old ones then. */
function rereading(f: Factory, ref: PlayRef): string | null {
  if (loadShown(f, ref)?.reread !== "reading") return null;
  const play = loadPlay(f, ref);
  const wait = pendingWait(play);
  const go = play.status === "running" || (wait && waiterAlive(wait)) ? "" : wait?.kind === "login" ? ` Sign in first (${loginCommand(play, wait.source)}).` : ` Run it on (gw ${play.status === "ready" ? "run" : "retry"} ${refString(ref)} --detach).`;
  return `Its idea is being read again, so its questions may change.${go} Wait until they are asked (gw wait ${refString(ref)}), read them (gw questions ${refString(ref)}), then answer.`;
}

/** Thrown when an answer is for a question that now asks something else, or that nobody has been shown: nothing was recorded. */
export class QuestionChanged extends FactoryError {}

/** Which of these questions the person saw in other words, and which they were never shown. */
function unseenOf(shown: Shown, questions: Question[]): { changed: Question[]; never: Question[] } {
  const unseen = questions.filter((x) => shown.questions[x.id] !== questionPrint(x));
  return { changed: unseen.filter((x) => shown.questions[x.id]), never: unseen.filter((x) => !shown.questions[x.id]) };
}

const ids = (questions: Question[]) => questions.map((x) => x.id).join(", ");
const whatItAsks = (x: Question, now = true) => `${x.id} ${now ? "now asks" : "asks"}: ${oneLine(x.question)} (default: ${oneLine(x.default)})`;
const whatTheyAsk = ({ changed, never }: ReturnType<typeof unseenOf>) => [...changed.map((x) => whatItAsks(x)), ...never.map((x) => whatItAsks(x, false))].join(". ");

/**
 * Refuses an answer to a question that isn't the one the person last saw, so words meant for the old Q1 never land on
 * the new one. `expect` is the print of the question they have in front of them, or of all of the play's questions. Once
 * the idea was read again an answer without one is refused too: another window may have shown the new question since. In
 * a play whose idea was read once, a question unchanged since passes, and so does one gw never showed.
 */
function refuseUnseen(f: Factory, ref: PlayRef, q: QuestionsFile, item: Question, expect?: string): void {
  const print = questionPrint(item);
  if (expect === print || (expect !== undefined && expect === questionsPrint(q))) return;
  const shown = loadShown(f, ref);
  const seen = !shown || shown.questions[item.id] === print;
  if (expect === undefined && seen && !expectFlag(f, ref, q)) return;
  const never = expect === undefined && !seen && !shown?.questions[item.id];
  const why = never
    ? `${item.id} is a question you haven't been shown`
    : expect !== undefined || !seen
      ? `${item.id} changed since you last saw it`
      : `This play's idea was read again since its questions were first asked, and gw can't tell which ${item.id} you read`;
  throw new QuestionChanged(`${why}, so nothing was recorded. ${whatItAsks(item, !never)}. To answer that: gw answer ${refString(ref)} ${item.id} '<your answer>' --expect ${print}`);
}

/** Why answers can't be told to be for the questions as they now read, or "" when they can. */
function readElsewhere(f: Factory, ref: PlayRef, from: ReadFrom | undefined): string {
  if (from) return from.print === questionsPrint(loadQuestions(f, ref)) ? "" : "this play's questions changed since you read them";
  return expectFlag(f, ref) ? "this play's idea was read again since its questions were first asked, and gw can't tell which ones you read" : "";
}

/**
 * A comment on one line with its answers left to write again: what was typed for other questions is never put back in a
 * command. The person's other words stay, before the first `Qn:`, because an answer runs to the next one.
 */
function answersBlank(comment: string): string {
  const { words, advice } = splitAdvice(comment);
  return [...besideAnswers(words), ...rulingAnswers(words).answers.map((a) => `${a.id}: <your answer>`)].join("; ") + (advice === null ? "" : ` (they agreed to this advice: ${advice})`);
}

/** The lines of a person's words without the answers in them. */
const besideAnswers = (words: string): string[] => words.split("\n").flatMap((line) => {
  const at = /(?<![\p{L}\p{N}_])Q\d+\s*[:=]/iu.exec(line)?.index;
  const own = oneLine(at === undefined ? line : line.slice(0, at).replace(/([\s;,]+(and|&))?[\s;,*-]*$/i, ""));
  return own ? [own] : [];
});

/** The questions these words answer, as they are now. All of the play's when it asks none of those any more. */
function toRead(q: QuestionsFile | null, words: string): Question[] {
  const named = new Set(rulingAnswers(words).answers.map((a) => a.id));
  const asked = (q?.questions ?? []).filter((x) => named.has(x.id));
  return asked.length ? asked : (q?.questions ?? []);
}

/** What they ask now. */
function askedNow(q: QuestionsFile | null, words: string, never: readonly Question[] = []): string {
  const named = new Set(rulingAnswers(words).answers.map((a) => a.id));
  const asked = (q?.questions ?? []).filter((x) => named.has(x.id));
  const gone = [...named].filter((id) => !asked.some((x) => x.id === id));
  return [...(gone.length ? [`It has no ${gone.join(" or ")} now`] : []), ...toRead(q, words).map((x) => whatItAsks(x, !never.some((n) => n.id === x.id)))].join(". ");
}

/**
 * Words as a printed command may hold them again. Answers to a play whose idea was read again go with the print of its
 * questions, and only when it's known they were read from those (`from`). If not, each is left to write again, and `asks`
 * says what they are asked now, to stand beside the command. "" when there is nothing to say. `beside` are the words
 * without answers, for a command that takes none.
 */
export function wordsAgain(f: Factory, ref: PlayRef, words: string, from?: ReadFrom): { words: string; expect: string; asks: string; beside: string } {
  const q = loadQuestions(f, ref);
  const expect = rulingAnswers(words).answers.length ? expectFlag(f, ref, q) : "";
  const current = !!from && !readElsewhere(f, ref, from);
  // A print somebody sent for a play read once is kept as they typed it.
  if (!expect || current) return { words, expect: expect || (current && from.named ? ` --expect ${from.print}` : ""), asks: "", beside: words };
  return { words: answersBlank(words), expect, asks: askedNow(q, words), beside: besideAnswers(splitAdvice(words).words).join("; ") };
}

/**
 * Words kept from a refused rejection, for a box that opens again and will send the questions' print as it is now
 * (`print`: as they read when the words were typed). Once the questions changed, an answer in them is left to write again,
 * whatever refused it: it was given to a question that may ask something else now. `asks` says what they ask, for the
 * screen to show, and `asked` are the questions it then has shown. Null when the words hold as they are.
 */
export function keptWords(f: Factory, ref: PlayRef, words: string, print: string | null): { words: string; asks: string; asked: Question[] } | null {
  const q = loadQuestions(f, ref);
  if (questionsPrint(q) === print || !rulingAnswers(words).answers.length) return null;
  return { words: answersBlank(words), asks: askedNow(q, words), asked: toRead(q, words) };
}

/**
 * The same for the `Qn: …` lines of a comment, wherever the play is and before anything is written, stopped or printed.
 * A question gw never showed is refused only once the idea was read again: read once, nothing else was ever asked under
 * its number. From then on they also need the print of the questions they were read from (`from`), because another
 * window may have shown the new ones since. A print that was sent and is of older questions is refused whatever the words
 * are. `command` is the same command with other words.
 */
export function refuseUnseenAnswers(f: Factory, ref: PlayRef, comment: string, from: ReadFrom | undefined, command: (words: string) => string): void {
  const { answers, mentioned } = rulingAnswers(comment);
  if (!answers.length && !from?.named) return;
  const named = answers.map((a) => a.id).join(", ");
  // Before the state of the play is looked at: its way on (gw answer, then a retry from Research) would be refused too.
  const again = answers.length ? rereading(f, ref) : null;
  if (again) throw new QuestionChanged(`Your comment answers ${named}, so nothing was recorded. ${again}`);
  const elsewhere = readElsewhere(f, ref, from);
  if (from?.named && !elsewhere) return;
  const q = loadQuestions(f, ref);
  const shown = loadShown(f, ref);
  const all = shown ? unseenOf(shown, (q?.questions ?? []).filter((x) => answers.some((a) => a.id === x.id))) : { changed: [], never: [] };
  const { changed, never } = { changed: all.changed, never: shown?.reread ? all.never : [] };
  if (!changed.length && !never.length && !elsewhere) return;
  const why = [
    ...(changed.length ? [`${ids(changed)}, which changed since you last saw ${changed.length === 1 ? "it" : "them"}`] : []),
    ...(never.length ? [`${ids(never)}, which you haven't been shown yet`] : []),
  ].join(", and ") || `${named}, but ${elsewhere}`;
  const print = questionsPrint(q);
  const flag = print && (from?.named || expectFlag(f, ref, q)) ? ` --expect ${print}` : "";
  const now = !q ? "It asks no questions now" : flag ? askedNow(q, comment, never) : whatTheyAsk({ changed, never });
  // Words that name a question without answering it were read from the old ones too, so they aren't put back either.
  const same = !flag || (!answers.length && mentioned.length) ? "" : answers.length ? ` To answer that: ${command(quoteArg(answersBlank(comment)))}${flag}` : ` If your words still hold: ${command(quoteArg(linesOf(comment).join("; ")))}${flag}`;
  throw new QuestionChanged(`${answers.length ? `Your comment answers ${why}` : elsewhere.replace(/^t/, "T")}, so nothing was recorded. ${now}. Read them all (gw questions ${refString(ref)}), then answer what they ask now.${same}`);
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

/**
 * The questions whose default the person accepted themselves, with `-` or `--defaults`, as they read now. From gw's own
 * record of it: questions.json says "default" of one Clarify assumed without asking too.
 */
export function acceptedDefaults(f: Factory, ref: PlayRef): Set<string> {
  const last = new Map(readEvents(f, ref).filter((e) => e.type === "question.answered").map((e) => [e.data.id, e.data] as const));
  return new Set(assumedAnswers(loadQuestions(f, ref)).filter((x) => {
    const said = last.get(x.id);
    return x.answeredBy !== "agent" && said?.by === "default" && said.print === questionPrint(x);
  }).map((x) => x.id));
}
/** Whose an assumed answer is, in a few words. */
export const assumedBy = (x: Question, accepted: ReadonlySet<string>): string => (x.answeredBy === "agent" ? "agent" : accepted.has(x.id) ? "you accepted the default" : "default");
export const assumedTitle = (accepted: ReadonlySet<string>): string => `defaults and the agent's own answers${accepted.size ? "" : "; you typed none of these"}`;

export function assumedLine(x: Question, accepted: ReadonlySet<string>): string {
  return `${x.id} [${x.priority}] ${x.question} assumed: ${x.answer} (${assumedBy(x, accepted)})`;
}

/** The words that take a question's default, like `-`: "default", "skip", "you decide", "whatever you think". */
export function takesDefault(text: string): boolean {
  return classifyReply(text) === "default";
}

/** Thrown when a reply isn't an answer ("idk", "ask the client"): nothing was recorded and the question stays as it was. */
export class AnswerLeftOpen extends FactoryError {}

/** The question on one line, for the person to forward to their client as it is. */
function forwardLine(q: Question): string {
  return `To ask the client, forward this: ${oneLine(q.question)} (if they have no preference: ${oneLine(q.default)})`;
}

/**
 * What the client answered to this same question in its other plays, once per distinct answer. Only the person's own
 * words count, and only a question worded the same: a near match could be about something else.
 */
function earlierAnswers(f: Factory, ref: PlayRef, q: Question): { play: string; answer: string }[] {
  const same = (s: string) => oneLine(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const out = new Map<string, { play: string; answer: string }>();
  for (const play of listPlays(f, ref.client)) {
    if (play.id === ref.id) continue;
    let theirs: Question[];
    try {
      theirs = personAnswers(loadQuestions(f, play));
    } catch {
      continue; // another play's unreadable questions.json is that play's problem
    }
    for (const x of theirs) {
      if (same(x.question) !== same(q.question) || !x.answer?.trim() || ["default", "open", "earlier"].includes(classifyReply(x.answer))) continue;
      if (!out.has(same(x.answer))) out.set(same(x.answer), { play: refString(play), answer: x.answer.trim() });
    }
  }
  return [...out.values()];
}

/**
 * A typed reply as the answer to record: their words, the default (`null`), or the client's one earlier answer to the
 * same question. Throws AnswerLeftOpen for a reply that answers nothing, before anything is written.
 */
function readAnswer(f: Factory, ref: PlayRef, q: Question, typed: string): { answer: string | null; note?: string } {
  const text = typed.trim();
  rejectPlaceholder(text, `${q.id}'s answer`);
  const kind = classifyReply(text);
  if (kind === "default") return { answer: null };
  const stays = q.status === "open" ? `${q.id} stays open` : `${q.id} keeps its answer (${oneLine(q.answer ?? "")})`;
  if (kind === "open") throw new AnswerLeftOpen(`${stays}: "${oneLine(text)}" isn't an answer, so nothing was recorded. ${forwardLine(q)}`);
  if (kind === "earlier") {
    const found = earlierAnswers(f, ref, q);
    if (found.length === 1) return { answer: found[0]!.answer, note: `${q.id} takes the client's earlier answer, from ${found[0]!.play}: "${oneLine(found[0]!.answer)}"` };
    const why = found.length ? `the client gave ${found.length} different answers to this question (${found.map((x) => `"${oneLine(x.answer)}" in ${x.play}`).join("; ")})` : "no other play of this client has an answer to this question";
    throw new AnswerLeftOpen(`${stays}: "${oneLine(text)}" can't be followed, because ${why}. ${found.length ? "Answer with the one you mean." : forwardLine(q)}`);
  }
  return { answer: text };
}

/**
 * The command that lets a person change this play now, wherever it is, ending every refusal that would otherwise only
 * say no. `words` is what they typed, put in the command so nothing has to be typed twice; `answers` says the words
 * are `Qn: …` lines, which only Research and earlier read. `typed` are the flags they typed them with, and `from` the
 * questions they read them from. Answers whose questions aren't known are left to write again (wordsAgain).
 */
export function changeCommand(f: Factory, play: PlayState, words = "<what to change>", opts: { answers?: boolean; running?: boolean; typed?: readonly TypedFlag[]; from?: ReadFrom } = {}): string {
  // A new play has questions of its own, so the words go into its idea as the person typed them, never a blank in their place.
  const again = opts.answers && play.status !== "done" ? wordsAgain(f, play, words, opts.from) : { words, expect: "", asks: "" };
  return `${changeWith(play, again.words, again.expect, opts)}${again.asks ? `. ${again.asks}` : ""}`;
}
function changeWith(play: PlayState, words: string, read: string, opts: { answers?: boolean; running?: boolean; typed?: readonly TypedFlag[] }): string {
  const ref = refString(play);
  const kept = goOnWords(opts.typed, words);
  const comment = `--comment ${quoteArg(oneLine(words))}`;
  if (play.status === "done") return `This play is finished; to change it, start a new one: gw idea ${play.client}${kept} ${quoteArg(`change ${ref}: ${oneLine(words)}`)}`;
  const order = pipelineFor(play.deliverable).map((s) => s.id);
  const gateA = order.indexOf("gate_a");
  const past = gateA >= 0 && order.indexOf(play.stage) > gateA;
  const stop = `gw stop ${ref}${play.status === "running" || opts.running ? " --force" : ""} --comment "changing the plan"`;
  if (past) {
    const reopen = `gw reopen ${ref} --gate A${kept}${read} ${comment}`;
    if (!opts.running && ["stopped", "blocked", "manual"].includes(play.status)) return `To change it: ${reopen}`;
    if (!opts.running && play.status === "gate" && !opts.answers) return `To change it: gw reject ${ref} --gate B${play.deliverable === "workflow" ? " --to plan" : ""}${kept} ${comment}`;
    return `${play.status === "running" || opts.running ? "Stop it first" : "To change it, stop it first"}: ${stop} && ${reopen}`;
  }
  // Retrying doesn't start a held play: only the person saying which client it is for does.
  if (isHeld(play)) return `It waits for you to say which client it is for, and hasn't started: gw show ${ref} has the commands`;
  const reject = `gw reject ${ref} --gate A${opts.answers && order.includes("research") ? " --to research" : ""}${kept}${read} ${comment}`;
  if (play.stage === "gate_a" && play.status === "gate") return `To change it: ${reject}`;
  if (play.stage === "gate_a" && play.status === "stopped") return `Put it back at the gate first: gw retry ${ref} && ${reject}`;
  // Before Gate A the person's answers are what a new Research reads; anything else they type is Gate A's to take.
  // One command per answer, and -- before the text: "--defaults" is an answer here, not a flag.
  const answers = opts.answers ? rulingAnswers(words).answers.map((a) => `gw answer ${ref} ${a.id}${read} -- ${quoteArg(oneLine(a.text))} && `) : [];
  const again = answers.length ? `${answers.join("")}gw retry ${ref} --from research` : null;
  if (play.stage === "clarify" && play.status === "waiting_human" && !opts.running) return `Answer its questions first (gw questions ${ref}), then at Gate A: ${reject}`;
  if (play.status === "running" || opts.running) return again ? `Stop it first: ${stop} && ${again}` : `Stop it first: ${stop} && gw retry ${ref}, then at Gate A: ${reject}`;
  if (again) return `To change it: ${play.status === "stopped" ? again : `${stop} && ${again}`}`;
  return `Get it to Gate A first: gw ${play.status === "ready" ? "run" : "retry"} ${ref}, then: ${reject}`;
}

/** Whether a stage's agent runs this. */
export const inStage = (): boolean => Boolean(process.env.GW_STAGE || process.env.GW_PLAY || process.env.GW_STAGE_PROOF);

/**
 * Refuses a decision that is only a person's when it comes from inside a stage session, as gw accept does: the engine sets
 * these for a stage's agent alone, so the agent can't approve its own plan. The agent's shell allowlist is not the only guard.
 */
export function refuseInStage(what: string): void {
  if (!inStage()) return;
  throw new FactoryError(`${what} is a person's to decide, so nothing was changed: it requires a person at the terminal, outside a play stage. Run it from your own shell, with GW_STAGE, GW_PLAY and GW_STAGE_PROOF unset.`);
}

/**
 * `fn` under the play's lease; when another process runs the play, the refusal says to stop it first, and what to run
 * then. `check` refuses words that aren't for the questions as they now read, before anybody is told to stop anything.
 * `busy`: what to do instead of stopping it, where that isn't the way on.
 */
export function withLeaseToChange<T>(f: Factory, ref: PlayRef, words: string | undefined, opts: { answers?: boolean; typed?: readonly TypedFlag[]; busy?: string; from?: ReadFrom; check?: () => ReadFrom | undefined | void }, fn: () => T): T {
  try {
    return withPlayLease(f, ref, fn);
  } catch (e) {
    if (!(e instanceof PlayBusyError)) throw e;
    const again = opts.answers && !opts.busy ? rereading(f, ref) : null;
    const from = (again ? undefined : opts.check?.()) ?? opts.from;
    throw new PlayBusyError(ref, e.lease, `nothing was recorded. ${opts.busy ?? (again || changeCommand(f, loadPlay(f, ref), words, { ...opts, from, running: true }))}`);
  }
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

/** How the person changes an assumed answer where the play is now, or null once it no longer can. For a view that shows those answers. */
export function changeAssumed(f: Factory, play: PlayState, id = "Qn"): string | null {
  const ref = refString(play);
  const answer = `gw answer ${ref} ${id} "<your answer>"${expectFlag(f, play)}`;
  const window = answerWindow(play);
  if (window === "clarify") return play.status === "stopped" ? `${answer} && gw retry ${ref}` : answer;
  if (window === "later") return `${answer} && gw retry ${ref} --from research`;
  if (play.stage === "gate_a" && play.status === "gate") return `gw reject ${ref} --gate A --to research --comment "${id}: <your answer>"${expectFlag(f, play)}`;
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
  putSettledBack(f, play);
}

/** Keep the answered round before Clarify follows up on it; the next round must carry every answer in it forward. */
export function startFollowUpRound(f: Factory, play: PlayState): void {
  const dir = playDir(f, play);
  putSettledBack(f, play);
  copyFileSync(questionsPath(f, play), join(dir, `questions-round-${play.clarifyRounds}.json`));
  appendEvent(f, play, "note", { clarifyRound: play.clarifyRounds + 1, of: f.config.maxClarifyRounds, reason: "following up on your answers" }, "clarify");
}

/** Render questions.md so humans (and Herdr annotate) can read the round at a glance. */
export function renderQuestionsMd(q: QuestionsFile, standing: (x: Question) => string | null = () => null): string {
  const lines = [`# Questions (round ${q.round})`, ""];
  for (const x of q.questions) {
    const state = x.status === "open" ? "OPEN" : x.status === "answered" ? `answered by ${x.answeredBy ?? "?"}` : "assumed default";
    lines.push(`## ${x.id} · ${x.priority} · ${state}`, "", x.question, "", `- Why it matters: ${x.why}`, `- Default: ${x.default}`);
    const said = standing(x);
    if (said) lines.push(`- Your standing answer: ${said}`);
    if (x.answer) lines.push(`- Answer: ${x.answer}${x.standing ? " (standing: holds for every later play of this client)" : ""}`);
    for (const h of x.history ?? []) lines.push(`- Earlier answer (${h.answeredBy}, replaced ${h.replacedAt.slice(0, 10)}): ${h.answer}`);
    lines.push("");
  }
  return lines.join("\n");
}

/** `answered`: the questions the person has just settled, which from here on nobody but them changes (kept.ts). */
function save(f: Factory, ref: PlayRef, q: QuestionsFile, answered: readonly string[] = []): void {
  writeArtifact(playDir(f, ref), "questions.json", q);
  writeAtomic(join(playDir(f, ref), "questions.md"), renderQuestionsMd(q, (x) => standingLine(f, ref, x)));
  if (answered.length) keepAnswers(f, ref, q, answered);
}

/** Every settled question as the person settled it: a run that was cut short may have left something else. */
function putSettledBack(f: Factory, ref: PlayRef): void {
  const dir = playDir(f, ref);
  const kept = loadKept(dir);
  if (kept) keptChanges(dir, loadPlay(f, ref), kept, true);
}

/**
 * Record a person's answer, or take the question's default (`answer` null, or words that say so: see takesDefault).
 * A reply that answers nothing ("idk") throws AnswerLeftOpen and records nothing; "same as last time" records the
 * client's one earlier answer and quotes it through `report`.
 * Answers can be given and changed while Clarify waits for them or is stopped, and after `gw stop` before
 * Gate A is approved (see answerWindow); a replaced answer stays in the question's history. Marking an answer
 * `standing` says it holds for every later play of the client: Gate B records it as precedent. Runs under the
 * play's lease, so it can't race a stage that rewrites questions.json. When no open questions remain, a
 * waiting play becomes ready to continue.
 */
export function answerQuestion(f: Factory, ref: PlayRef, id: string, answer: string | null, opts: { standing?: boolean; vouched?: Vouched; expect?: string; report?: (line: string) => void } = {}): QuestionsFile {
  refuseInStage("An answer");
  refuseAdvice(answer, "This answer");
  refuseSecrets(answer, "This answer", opts.vouched);
  const words = answer?.trim() ? `${id}: ${answer.trim()}` : `${id}: <your answer>`;
  /** Wherever the play is: an answer read from another question is never put in a command either. */
  const check = (q = loadQuestions(f, ref)): ReadFrom | undefined => {
    const item = q?.questions.find((x) => x.id === id);
    if (q && !item) throw new FactoryError(`No question ${shownBack(id)}`);
    if (!q || !item) return undefined;
    refuseUnseen(f, ref, q, item, opts.expect);
    return { print: questionsPrint(q), ...(opts.expect === undefined ? {} : { named: true }) };
  };
  return hidingAddresses(f, ref, [answer], () => withLeaseToChange(f, ref, words, { answers: true, typed: opts.vouched?.typed, check: () => check() }, () => {
    const play = loadPlay(f, ref);
    assertNotRetired(play, "take answers");
    const q = loadQuestions(f, ref);
    if (!q) throw new FactoryError("This play has no questions.");
    const again = rereading(f, ref);
    if (again) throw new QuestionChanged(`${id} wasn't answered. ${again}`);
    const item = q.questions.find((x) => x.id === id);
    if (!item) throw new FactoryError(`No question ${shownBack(id)}`);
    const from = check(q);
    if (!answerWindow(play)) {
      const state = item.status === "open" ? `${id} wasn't answered: answers are taken while Clarify waits for them, and ${refString(play)} is at ${play.stage} · ${play.status}` : `${id} is already ${item.status}`;
      throw new FactoryError(`${state}. ${changeCommand(f, play, words, { answers: true, typed: opts.vouched?.typed, from })}`);
    }
    if (answer !== null && !answer.trim()) throw new FactoryError("Answer is empty");
    refuseAddresses(f, play, addressRule(f, play), [answer], { nothing: `${id} wasn't answered`, again: sameCommand("answer", ref, ` ${id}${opts.standing ? " --standing" : ""}${goOnWords(opts.vouched?.typed, "<…>")}`, ' "<the same words>"'), vouched: opts.vouched });
    const read = answer === null ? { answer: null } : readAnswer(f, ref, item, answer);
    const typed = read.answer;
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
    save(f, ref, q, [id]);
    appendEvent(f, ref, "question.answered", { id, by: item.answeredBy, print: questionPrint(item), standing: item.standing, replaced: item.history?.at(-1)?.answer }, "clarify");
    resumeIfAnswered(f, ref, q);
    // With --json, console.log is stderr, so stdout stays one JSON object.
    if ("note" in read && read.note) (opts.report ?? console.log)(read.note);
    return q;
  }));
}

/**
 * Every open question takes its default, but for one that is about a standing answer of the client's (standing-answers.ts):
 * its default may go against what the person said for every play, so it stays open for them. Once the idea was read again, `from` names the questions they were read from
 * (`gw answer --defaults --expect`): without it, defaults nobody in this window has seen could be taken.
 */
export function acceptAllDefaults(f: Factory, ref: PlayRef, from?: ReadFrom, typed?: readonly TypedFlag[]): QuestionsFile {
  refuseInStage("Taking the defaults");
  // Before anybody is told to stop a play that runs: a print of older questions is refused wherever the play is.
  const stale = (q: QuestionsFile | null) => q && from?.named && !rereading(f, ref) && refuseDefaults(f, ref, q, from, typed);
  try {
    return withPlayLease(f, ref, () => takeDefaults(f, ref, stale, from, typed));
  } catch (e) {
    const q = e instanceof PlayBusyError && !rereading(f, ref) ? loadQuestions(f, ref) : null;
    if (q) refuseDefaults(f, ref, q, from, typed);
    throw e;
  }
}

/** Refuses defaults of questions nobody is known to have read here. Every default is taken whatever the questions are, but not those of a new reading before anyone has seen them. */
function refuseDefaults(f: Factory, ref: PlayRef, q: QuestionsFile, from: ReadFrom | undefined, typed: readonly TypedFlag[] | undefined): void {
  const shown = loadShown(f, ref);
  const open = openQuestions(q);
  const elsewhere = open.length || from?.named ? readElsewhere(f, ref, from) : "";
  const all = shown && (elsewhere || !from?.named) ? unseenOf(shown, open) : { changed: [], never: [] };
  const unseen = { changed: all.changed, never: shown?.reread ? all.never : [] };
  const why = [...(unseen.changed.length ? [`${ids(unseen.changed)} changed since you last saw the questions`] : []), ...(unseen.never.length ? [`you haven't been shown ${ids(unseen.never)}`] : [])].join(", and ") || elsewhere;
  if (!why) return;
  const flag = expectFlag(f, ref, q);
  const now = flag || from?.named ? (open.length ? open : q.questions).map((x) => whatItAsks(x, !unseen.never.includes(x))).join(". ") : whatTheyAsk(unseen);
  throw new QuestionChanged(`${why.replace(/^[yt]/, (c) => c.toUpperCase())}, so no default was taken. ${now}. Read them first: gw questions ${refString(ref)}${flag && open.length ? `. To take these defaults: gw answer ${refString(ref)} --defaults${goOnWords(typed)}${flag}` : ""}`);
}

function takeDefaults(f: Factory, ref: PlayRef, stale: (q: QuestionsFile) => void, from: ReadFrom | undefined, typed: readonly TypedFlag[] | undefined): QuestionsFile {
  const play = loadPlay(f, ref);
  assertNotRetired(play, "take answers");
  const q = loadQuestions(f, ref);
  // A segment, function, routine or search play has no Clarify stage, so it never has questions to default.
  if (!q) throw new FactoryError(play.deliverable === "workflow" ? "This play has no questions." : `${refString(play)} has no questions: a ${play.deliverable.replace(/_/g, " ")} play has no Clarify stage.`);
  const again = rereading(f, ref);
  if (again) throw new QuestionChanged(`No default was taken. ${again}`);
  stale(q);
  // Only Clarify asks open questions, so defaults are taken only while it waits. The shared refusal's "gw stop,
  // answer, then retry" route changes one assumed answer; it never reopens questions for --defaults.
  if (answerWindow(play) !== "clarify") {
    const change = changeAssumed(f, play);
    const asks = change && expectFlag(f, ref, q) ? ` ${q.questions.map((x) => whatItAsks(x)).join(". ")}.` : "";
    throw new FactoryError(
      `${refString(play)} is at ${play.stage} · ${play.status}; the defaults are taken only while Clarify waits for answers, and ${openQuestions(q).length ? "it isn't waiting" : "no question is open"}.${asks}${change ? ` To change an assumed answer: ${change}` : ""}`,
    );
  }
  refuseDefaults(f, ref, q, from, typed);
  const all = standingAnswers(f, ref.client);
  const open = openQuestions(q).filter((x) => !standingFor(all, x).length);
  for (const x of open) {
    x.status = "assumed";
    x.answer = x.default;
    x.answeredBy = "default";
    appendEvent(f, ref, "question.answered", { id: x.id, by: "default", print: questionPrint(x) }, "clarify");
  }
  save(f, ref, q, open.map((x) => x.id));
  resumeIfAnswered(f, ref, q);
  return q;
}

/** What a play waiting in Clarify says about itself: how many questions are open now, and which round this is. */
export function questionsWaiting(f: Factory, play: PlayState, q: QuestionsFile | null): string {
  const open = openQuestions(q).length;
  const max = f.config.maxClarifyRounds;
  const last = play.clarifyRounds >= max ? ", the last: Research starts once they're answered" : "";
  return `${open} question${open === 1 ? "" : "s"} waiting for you (Clarify round ${play.clarifyRounds} of ${max}${last})`;
}

/** After an answer: the play goes on when none is open, and otherwise says how many still are. That is the same wait, so no event starts a new one. */
function resumeIfAnswered(f: Factory, ref: PlayRef, q: QuestionsFile): void {
  const state = loadPlay(f, ref);
  if (state.stage !== "clarify" || state.status !== "waiting_human") return;
  if (openQuestions(q).length) savePlay(f, { ...state, statusMessage: questionsWaiting(f, state, q) });
  else setStatus(f, state, "ready", "All questions answered");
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
  save(f, ref, q, [`Q${next}`]);
  appendEvent(f, ref, "question.answered", { id: `Q${next}`, by: "human", reading: true }, "clarify");
}

/** What a rejection or reopening did with one answer (`Q1: …`) in its comment. `message` is the line a person reads. */
export interface AnswerRuling {
  id: string;
  /** Whether questions.json holds the person's answer now. */
  applied: boolean;
  message: string;
}

/**
 * A Gate A rejection (or reopening) back at Decompose, Research or Spec may carry answers: `Q1: EMEA only; Q3: yes`.
 * Each one replaces the answer it changes, as the person's own: an assumed default, the agent's answer, or what the
 * person said earlier (people change their minds after a call; their latest words bind, the old ones stay in history).
 * Only a person rejects a gate, so these are always their words. Returns one entry per question the comment names,
 * saying what it is now or why it didn't change, so nothing they typed is dropped without a word.
 */
export function applyRulingAnswers(f: Factory, ref: PlayRef, comment: string, by: string): AnswerRuling[] {
  const { answers, mentioned } = rulingAnswers(comment);
  const q = loadQuestions(f, ref);
  const rulings: AnswerRuling[] = [];
  const say = (id: string, applied: boolean, message: string) => void rulings.push({ id, applied, message });
  const changed: string[] = [];
  for (const a of answers) {
    const item = q?.questions.find((x) => x.id === a.id);
    if (!q || !item) {
      say(a.id, false, `${a.id} not applied: this play has no such question. It stays in your comment as feedback.`);
      continue;
    }
    let read: ReturnType<typeof readAnswer>;
    try {
      read = readAnswer(f, ref, item, a.text);
    } catch (e) {
      if (!(e instanceof FactoryError)) throw e;
      say(a.id, false, `${a.id} not applied. ${e.message}`);
      continue;
    }
    const was = item.answer;
    const next = read.answer ?? item.default;
    const author = read.answer === null ? ("default" as const) : ("human" as const);
    if (item.status !== "open" && item.answeredBy === author && was?.trim() === next) {
      say(a.id, true, `${a.id} already says that: ${oneLine(next)}`);
      continue;
    }
    if (item.status !== "open") item.history = [...(item.history ?? []), { status: item.status, answer: was ?? "", answeredBy: item.answeredBy ?? "default", standing: item.standing || undefined, replacedAt: nowIso() }];
    item.status = author === "human" ? "answered" : "assumed";
    item.answer = next;
    item.answeredBy = author;
    item.standing = undefined;
    changed.push(item.id);
    say(a.id, true, `${read.note ? `${read.note}\n` : ""}${a.id} now: ${oneLine(next)}${author === "default" ? " (its default)" : ""}${was ? ` (was: ${oneLine(was)})` : ""}`);
    appendEvent(f, ref, "question.answered", { id: item.id, by: author, ruling: by }, "clarify");
  }
  rulings.push(...advisedAnswers(f, ref, comment));
  for (const id of mentioned) say(id, false, `${id} not changed: you name it without an answer. To change it, write ${id}: <your answer>`);
  if (q && changed.length) save(f, ref, q, changed);
  return rulings;
}

/** The play's questions that only the advice in a comment names (advice.ts): agreeing to it changes no answer, because an answer is kept as the person's own words. */
export function advisedAnswers(f: Factory, ref: PlayRef, comment: string): AnswerRuling[] {
  const { answers, mentioned } = rulingAnswers(comment);
  const own = new Set([...answers.map((a) => a.id), ...mentioned]);
  const advised = rulingAnswers(splitAdvice(comment).advice ?? "");
  const asked = loadQuestions(f, ref)?.questions ?? [];
  return [...new Set([...advised.answers.map((a) => a.id), ...advised.mentioned])]
    .filter((id) => !own.has(id) && asked.some((x) => x.id === id))
    .map((id) => ({ id, applied: false, message: `${id} not changed: only the advice names it, and an answer has to be the person's own. To change it, ask them, and write ${id}: <their answer>` }));
}

/** Refuses a comment holding gw's own `Qn: <your answer>` or `D1: <your ruling>` unfilled, before anything is written. */
export function rejectPlaceholderAnswers(comment: string): void {
  const empty = rulingAnswers(comment).answers.find((a) => isPlaceholder(a.text));
  if (empty) rejectPlaceholder(empty.text, `${empty.id}'s answer`, "your answer");
  rejectNumberedBlank(comment, "--comment", undefined, true);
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
    // Their answer belongs to the question as they read it, so all of that comes along: only its number is the new round's.
    if (same) q.questions[q.questions.indexOf(same)] = { ...old, id: same.id, unknowns: same.unknowns };
    else {
      const next = Math.max(0, ...q.questions.map((x) => Number(x.id.slice(1)))) + 1;
      q.questions.push({ ...old, id: q.questions.some((x) => x.id === old.id) ? `Q${next}` : old.id, unknowns: undefined });
    }
    carried++;
  }
  if (carried) save(f, ref, q);
  return carried;
}
