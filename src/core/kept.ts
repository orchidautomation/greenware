import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { writeArtifact, writeSignedRecord } from "./artifacts.ts";
import type { Factory } from "./factory.ts";
import { writeAtomic } from "./fsutil.ts";
import { canonical, verifyRecord } from "./integrity.ts";
import { appendEvent, type PlayRef, playDir } from "./play.ts";
import { Breakdown, KeptAgreed, type PlayState, type Question, QuestionsFile, type StageId } from "./schemas.ts";

/**
 * What gw itself saved of everything a play's person agreed to (ORCHID-744): how the idea was read when Decompose ended,
 * each question whole at the moment it was settled, and what Research and Spec stated when they were accepted. The files
 * the stages read are in the play's folder, where an agent can write, and a run can end in ways that check nothing
 * (Ctrl-C, a runner that fails, a killed process). So they are compared with this record, never with how a stage found
 * them, before and after each stage, and Gate A lists what is in the record.
 *
 * It is signed, no stage may write it, and it stays on this computer like the rest of the play's `.greenware/`. A play
 * without one (an older gw's, or one picked up on another computer) is recorded as its files are when it next runs. The
 * play's history, which git carries, says which record is the last one.
 */
export interface Kept {
  /** breakdown.json, as it was written. */
  reading?: string;
  /** Every question that isn't open. */
  questions: Question[];
  /** What the stage's `agreed` said. Null: a stage of an older gw's, which never said it. Absent: gw doesn't have it. */
  stated: { research?: unknown; spec?: unknown };
}

export const KEPT_FILE = ".greenware/agreed.json";
const STATED_IN = { research: "requirements.json", spec: "contract.json" } as const;
/** As much of a record's signature as tells it from another one. */
const MARK = 16;
type Stated = keyof typeof STATED_IN;

const read = (dir: string, file: string): string | null => {
  const path = join(dir, file);
  return existsSync(path) ? readFileSync(path, "utf8") : null;
};
const parsed = (text: string | null): Record<string, unknown> | null => {
  try {
    const x: unknown = JSON.parse(text ?? "");
    return x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};
const questionsIn = (dir: string): QuestionsFile | null => {
  const r = QuestionsFile.safeParse(parsed(read(dir, "questions.json")));
  return r.success ? r.data : null;
};
const settled = (q: QuestionsFile | null): Question[] => (q?.questions ?? []).filter((x) => x.status !== "open");
/** The idea is being read again, or for the first time: Clarify writes its questions afresh, under numbers of their own. */
export const asksAfresh = (play: Pick<PlayState, "stage" | "clarifyRounds">): boolean => play.stage === "decompose" || (play.stage === "clarify" && play.clarifyRounds === 0);

/** Which record the play's own history says is the last one, whichever computer it was saved on. */
function lastSaved(dir: string): string | null {
  for (const line of (read(dir, "events.jsonl") ?? "").split("\n").reverse()) {
    if (!line.includes('"agreedSaved":"')) continue;
    const e = parsed(line);
    const mark = e?.type === "note" ? (e.data as { agreedSaved?: unknown } | undefined)?.agreedSaved : undefined;
    if (typeof mark === "string") return mark;
  }
  return null;
}

/**
 * The record in a play's folder, or null when there is none, it isn't gw's own, or it isn't the last one: a teammate
 * answered on another computer, and git brought their files here, but not their record. The files are newer then.
 */
export function loadKept(dir: string): Kept | null {
  const raw = parsed(read(dir, KEPT_FILE));
  // <factory>/plays/<client>/<play>: the key is the factory's.
  const r = raw && verifyRecord(resolve(dir, "../../.."), raw) ? KeptAgreed.safeParse(raw) : null;
  if (!r?.success || r.data.mac.slice(0, MARK) !== lastSaved(dir)) return null;
  const { mac: _, ...kept } = r.data;
  return kept;
}

const same = (a: unknown, b: unknown) => canonical(a ?? null) === canonical(b ?? null);
function save(f: Factory, ref: PlayRef, kept: Kept): void {
  // Through JSON, so that what is signed is what is read back.
  const { mac } = writeSignedRecord(f, join(playDir(f, ref), KEPT_FILE), "agreed.json", JSON.parse(JSON.stringify(kept)) as Record<string, unknown>);
  appendEvent(f, ref, "note", { agreedSaved: mac.slice(0, MARK) });
}

const statedIn = (dir: string, stage: Stated): unknown => {
  const file = parsed(read(dir, STATED_IN[stage]));
  return file ? (file.agreed ?? null) : undefined;
};

/** The record of a play that has none yet: its files as they are. */
function adopted(dir: string): Kept {
  const reading = read(dir, "breakdown.json");
  const agreed = (stage: Stated) => statedIn(dir, stage);
  return { ...(Breakdown.safeParse(parsed(reading)).success ? { reading: reading! } : {}), questions: settled(questionsIn(dir)), stated: { research: agreed("research"), spec: agreed("spec") } };
}

const shown = (x: unknown) => (x === undefined ? "nothing" : JSON.stringify(x));
/** What is different, field by field, whatever fields there are. */
export function fieldChanges(was: Record<string, unknown>, now: Record<string, unknown>): string {
  return [...new Set([...Object.keys(was), ...Object.keys(now)])].filter((k) => !same(was[k], now[k])).map((k) => `${k}: ${shown(was[k])} became ${shown(now[k])}`).join("; ");
}

/** What is no longer as it was agreed to. */
export interface KeptChange {
  /** `breakdown.json`, or the question's `Q1`. */
  what: string;
  /** `job: "…" became "…"`, `was deleted`. */
  how: string;
}

/** The questions with every settled one as gw saved it. For the stages after Clarify: a re-read asks afresh. */
export function settledAsKept(dir: string, kept = loadKept(dir)): Question[] {
  const file = questionsIn(dir)?.questions ?? [];
  if (!kept) return file;
  const ours = new Map(kept.questions.map((x) => [x.id, x]));
  const there = new Set(file.map((x) => x.id));
  // One that was removed goes back in front, where it was.
  return [...kept.questions.filter((x) => !there.has(x.id)), ...file.map((x) => ours.get(x.id) ?? x)];
}

/** What the files say differently from the record, and with `write`, the files put back as they were. */
export function keptChanges(dir: string, play: Pick<PlayState, "stage" | "clarifyRounds">, kept: Kept, write = false): KeptChange[] {
  const out: KeptChange[] = [];
  if (kept.reading !== undefined && play.stage !== "decompose") {
    const text = read(dir, "breakdown.json");
    const [was, now] = [parsed(kept.reading), parsed(text)];
    const how = text === null ? "was deleted" : !now ? "can't be read any more" : fieldChanges(was ?? {}, now);
    if (how) {
      out.push({ what: "breakdown.json", how });
      if (write) writeArtifact(dir, "breakdown.json", was);
    }
  }
  if (kept.questions.length && !asksAfresh(play)) {
    const file = questionsIn(dir);
    const at = new Map((file?.questions ?? []).map((x) => [x.id, x]));
    const changed = kept.questions.flatMap((was): KeptChange[] => {
      const now = at.get(was.id);
      const how = now ? fieldChanges(was, now) : "was removed";
      return how ? [{ what: was.id, how }] : [];
    });
    out.push(...changed);
    if (write && changed.length) writeArtifact(dir, "questions.json", { round: file?.round ?? Math.max(1, play.clarifyRounds), questions: settledAsKept(dir, kept) });
  }
  return out;
}

/** What Research and Spec stated, put back in their files when a later stage changed or dropped it. The rest of the file is that stage's to update. */
function putBackStated(dir: string, stage: StageId, kept: Kept): void {
  for (const s of stage === "plan" ? (["research", "spec"] as const) : stage === "spec" ? (["research"] as const) : []) {
    const now = (kept.stated[s] ?? null) === null ? null : parsed(read(dir, STATED_IN[s]));
    if (now && !same(now.agreed, kept.stated[s])) writeAtomic(join(dir, STATED_IN[s]), `${JSON.stringify({ ...now, agreed: kept.stated[s] }, null, 2)}\n`);
  }
}

/** Before a stage: whatever happened since the last one, its agent reads what the person agreed to. Returns the record, for keptAfter. */
export function keptBefore(f: Factory, play: PlayState): { kept: Kept; changed: KeptChange[] } {
  const dir = playDir(f, play);
  const found = loadKept(dir);
  const kept = found ?? adopted(dir);
  if (!found && (kept.reading !== undefined || kept.questions.length)) save(f, play, kept);
  const changed = keptChanges(dir, play, kept, true);
  putBackStated(dir, play.stage, kept);
  return { kept, changed };
}

/** After a stage, however it ended: puts back what it changed, and returns the errors that name each change. */
export function keptAfter(f: Factory, play: PlayState, kept: Kept): string[] {
  const dir = playDir(f, play);
  if ((kept.reading !== undefined || kept.questions.length) && !same(loadKept(dir), kept)) save(f, play, kept);
  // A question gw never saved an answer to can't have one: the engine carries earlier answers over itself. Clarify's own
  // check refuses a settled question for the person; this is one that Clarify says is its own.
  const theirs = play.stage === "clarify" ? (questionsIn(dir)?.questions ?? []).filter((x) => x.answeredBy === "human" && x.source === "auto" && (asksAfresh(play) || !kept.questions.some((k) => k.id === x.id))) : [];
  const changed = keptChanges(dir, play, kept, true);
  putBackStated(dir, play.stage, kept);
  return [
    ...changed.map(({ what, how }) => {
      if (what === "breakdown.json") return `breakdown.json was ${how === "was deleted" ? "deleted" : `changed (${how})`} by this stage and has been put back. It is how the person's idea was read, and they agreed to it: only Decompose writes it. Read it, never edit it, and say in "agreed" what isn't in your own work`;
      return `questions.json: ${what} is settled, and this stage changed it (${how}). It has been put back; keep it exactly as it was, with its id. The answer belongs to the question as it was asked: to ask something else, add a new question with a new id`;
    }),
    ...theirs.map((x) => `questions.json: ${x.id} has "answeredBy": "human", and the person never answered it. gw records their answers and carries earlier ones over itself: leave it open, or answer it as the agent`),
  ];
}

/** Once a stage's work is accepted: what it settled is on record from here on. */
export function keepAccepted(f: Factory, play: PlayState): void {
  const dir = playDir(f, play);
  const kept = loadKept(dir) ?? adopted(dir);
  if (play.stage === "decompose") kept.reading = read(dir, "breakdown.json") ?? undefined;
  else if (play.stage === "clarify") {
    const now = settled(questionsIn(dir));
    kept.questions = asksAfresh(play) ? now : [...kept.questions, ...now.filter((x) => !kept.questions.some((k) => k.id === x.id))];
  } else if (play.stage === "research" || play.stage === "spec") kept.stated[play.stage] = statedIn(dir, play.stage);
  else return;
  save(f, play, kept);
}

/** Once the person settled these questions: each as it was asked, with what they said. */
export function keepAnswers(f: Factory, ref: PlayRef, q: QuestionsFile, answered: readonly string[]): void {
  const kept = loadKept(playDir(f, ref));
  if (!kept) return save(f, ref, adopted(playDir(f, ref)));
  const now = new Map(settled(q).filter((x) => answered.includes(x.id)).map((x) => [x.id, x]));
  const known = new Set(kept.questions.map((x) => x.id));
  save(f, ref, { ...kept, questions: [...kept.questions.map((x) => now.get(x.id) ?? x), ...[...now.values()].filter((x) => !known.has(x.id))] });
}
