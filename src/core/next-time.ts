/**
 * "For next time" (ORCHID-753): what a play taught, listed at Gate B and accepted with it, so the client's later plays
 * start from it. Each thing has one home:
 *
 * - a fact about the client, or an answer the person marked standing: answers.md (recordPrecedent);
 * - an audience the play ran on: audiences.md (recordRecipes);
 * - a choice made for this play, a correction, a problem and how it was solved: clients/<id>/lessons/<play>.md, here.
 *
 * One lessons file per play, so two plays saved at once never change the same one. It is markdown a person may edit: a
 * line taken out is a lesson withdrawn. Everything here is read from what the play already records; no model writes it.
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { RECIPES_FILE, readRecipesFile } from "./audience-recipes.ts";
import { clientDir, type Factory } from "./factory.ts";
import { readText, writeAtomic } from "./fsutil.ts";
import { loadPlay, type PlayRef, playDir, readEvents, refString } from "./play.ts";
import { hidePrivate } from "./private-data.ts";
import { loadQuestions } from "./questions.ts";
import { oneLine } from "./reasons.ts";
import { precedentOf } from "./requirements.ts";
import type { Approval, PlayState } from "./schemas.ts";
import { audienceTable, section } from "./validate.ts";

export type LessonKind = "choice" | "audience" | "correction" | "problem";

export interface Lesson {
  kind: LessonKind;
  text: string;
  /** What was done about it, for a correction or a problem. */
  then?: string;
  /** The one file that keeps it, from the factory's root. */
  home: string;
  /** Its number in the play's lessons file. None when its home is another file. */
  n?: number;
}

export const lessonsPath = (ref: PlayRef): string => `clients/${ref.client}/lessons/${ref.id}.md`;

const short = (text: string, max = 400): string => {
  const line = oneLine(hidePrivate(text));
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};
const quote = (text: string): string => `"${short(text)}"`;

/** Rejections, reopened gates and corrected readings, in the person's words, oldest first. */
function corrections(f: Factory, ref: PlayRef): Omit<Lesson, "home">[] {
  const out: Omit<Lesson, "home">[] = [];
  for (const e of readEvents(f, ref)) {
    const d = e.data as { gate?: unknown; decision?: unknown; comment?: unknown; to?: unknown; readingCorrected?: unknown };
    const at = e.ts.slice(0, 10);
    if (typeof d.readingCorrected === "string") out.push({ kind: "correction", text: `The idea was read wrong. The person said: ${quote(d.readingCorrected)}`, then: `the idea was read again (${at})` });
    if (typeof d.comment !== "string" || !d.comment.trim()) continue;
    if (e.type === "gate.reopened") out.push({ kind: "correction", text: `After Gate ${d.gate} was approved, the person changed it: ${quote(d.comment)}`, then: `the gate was reopened and the play redone from there (${at})` });
    else if (e.type === "gate.decided" && d.decision === "rejected") out.push({ kind: "correction", text: `Sent back at Gate ${d.gate}: ${quote(d.comment)}`, then: `redone and shown again at the gate (${at})` });
  }
  return out;
}

/** What Verify, Audit or a stage stopped on, and what settled it. */
function problems(f: Factory, play: PlayState): Omit<Lesson, "home">[] {
  const out: Omit<Lesson, "home">[] = [];
  const ruled = (x: { text: string; findingText?: string }) => short(x.findingText ?? x.text);
  for (const x of play.fixed ?? []) if (x.state === "fixed") out.push({ kind: "problem", text: ruled(x), then: `Build fixed it${x.said ? ` as the person asked: ${quote(x.said)}` : ""}, and a later test confirmed the fix` });
  const accepted = new Set<string>();
  for (const x of play.accepted ?? []) {
    // The same finding is recorded again for each draft that raises it.
    if (accepted.has(ruled(x)) || !accepted.add(ruled(x))) continue;
    out.push({ kind: "problem", text: ruled(x), then: `accepted as it is${x.said ? `: ${quote(x.said)}` : ""}` });
  }
  const seen = new Set<string>();
  for (const e of readEvents(f, play)) {
    const d = e.data as { to?: unknown; message?: unknown };
    if (e.type !== "status.changed" || typeof d.message !== "string") continue;
    const back = /^Back to Build: /.test(d.message);
    // A finding a person ruled on is above, with their ruling.
    if (!back && ((d.to !== "manual" && d.to !== "blocked") || /^Needs a human: /.test(d.message))) continue;
    const text = short(d.message, 240);
    if (seen.has(text) || !seen.add(text)) continue;
    out.push(back ? { kind: "problem", text: `The first draft didn't pass: ${text}`, then: "fixed in the draft, and the tests ran again" } : { kind: "problem", text: `${e.stage ?? "A stage"} stopped: ${text}`, then: "put right, and the stage ran again" });
  }
  return out;
}

/** Choices made for this play alone: answers a person gave, what they said when they approved, and what they let go untested. */
function choices(f: Factory, ref: PlayRef, a: Approval | null, b: Approval | null): Omit<Lesson, "home">[] {
  const out: Omit<Lesson, "home">[] = [];
  for (const q of loadQuestions(f, ref)?.questions ?? []) {
    if (q.status === "answered" && q.answeredBy === "human" && !q.standing && q.answer?.trim()) out.push({ kind: "choice", text: `${short(q.question, 240)} The person chose: ${quote(q.answer)}` });
  }
  for (const [gate, x] of [["A", a], ["B", b]] as const) {
    if (x?.decision !== "approved") continue;
    if (x.comment?.trim()) out.push({ kind: "choice", text: `Said when approving Gate ${gate}: ${quote(x.comment)}` });
    if (x.waiveGold) out.push({ kind: "choice", text: `Built without holdouts to test against: ${quote(x.waiveGold)}` });
    if (x.acceptUnverified) out.push({ kind: "choice", text: `Published with some checks unverified: ${quote(x.acceptUnverified)}` });
    if (x.acceptFailed) out.push({ kind: "choice", text: `Published with some checks failed: ${quote(x.acceptFailed)}` });
  }
  return out;
}

/** The source and suppression audiences of the approved plan. One with a recipe key is kept in audiences.md. */
export function audiencesUsed(f: Factory, ref: PlayRef): { role: string; name: string; key: string; why: string }[] {
  const plan = readText(join(playDir(f, ref), "plan.md"));
  if (!plan) return [];
  return audienceTable(section(plan, "## Audiences")).rows.flatMap((r) => {
    const role = r.role.toLowerCase();
    return role === "source" || role === "suppression" ? [{ role, name: oneLine(r.audience.replace(/`/g, "")), key: r.key.replace(/`/g, ""), why: oneLine(r.justification) }] : [];
  });
}

/** Everything this play leaves for the next one, each with the file that keeps it. Gate B shows this list before it is approved. */
export function nextTime(f: Factory, ref: PlayRef, approvals: { a: Approval | null; b: Approval | null }): Lesson[] {
  const play = loadPlay(f, ref);
  const client = `clients/${ref.client}`;
  const kept: Lesson[] = precedentOf(f, ref).map((x) => ({ kind: "choice", text: `${x.key}: ${short(x.answer)}`, home: `${client}/answers.md` }));
  for (const x of audiencesUsed(f, ref)) {
    kept.push({ kind: "audience", text: `${x.role}: ${short(x.name, 160)}${x.why ? ` (${short(x.why, 240)})` : ""}`, home: /^audience\.(?:source|suppression)\./.test(x.key) ? `${client}/audiences.md` : lessonsPath(ref) });
  }
  const own = [...choices(f, ref, approvals.a, approvals.b), ...corrections(f, ref), ...problems(f, play)].map((x): Lesson => ({ ...x, home: lessonsPath(ref) }));
  let n = 0;
  return [...kept, ...own].map((x) => (x.home === lessonsPath(ref) ? { ...x, n: ++n } : x));
}

export const lessonLine = (x: Lesson): string => `${x.kind}: ${x.text}${x.then ? ` → ${x.then}` : ""}`;

/** The list as Gate B shows it. Empty when the play taught nothing new. */
export function nextTimeLines(f: Factory, ref: PlayRef, approvals: { a: Approval | null; b: Approval | null }): string[] {
  const found = nextTime(f, ref, approvals);
  if (!found.length) return [];
  return [`For next time: approving Gate B also keeps these for ${ref.client}'s later plays:`, ...found.map((x) => `  ${lessonLine(x)}  [${x.home.split("/").slice(2).join("/")}]`)];
}

/**
 * Writes the play's lessons file, once Gate B is approved. Returns how many things were kept, wherever their home is.
 * Written again for a play that comes back to Gate B: the newest approval's list replaces the earlier one.
 */
export function recordNextTime(f: Factory, ref: PlayRef, approvals: { a: Approval | null; b: Approval }): number {
  const all = nextTime(f, ref, approvals);
  const own = all.filter((x) => x.n !== undefined);
  const elsewhere = [...new Set(all.filter((x) => x.n === undefined).map((x) => x.home))];
  const recipes = readRecipesFile(join(clientDir(f, ref.client), RECIPES_FILE)).recipes.filter((r) => r.play === refString(ref)).map((r) => r.key);
  const pointers = elsewhere.map((home) => `- ${all.filter((x) => x.home === home).length} in \`${home}\`${home.endsWith("audiences.md") && recipes.length ? `: ${recipes.map((k) => `\`${k}\``).join(", ")}` : ""}`);
  const by = approvals.b;
  writeAtomic(
    join(f.root, lessonsPath(ref)),
    `# For next time: ${refString(ref)}

Accepted with Gate B by ${oneLine(by.by)} on ${by.at.slice(0, 10)}. Use what fits a later play, and name it there as \`lesson ${ref.id}#<number>\`. A line that no longer holds can be deleted.

${own.length ? own.map((x) => `- **#${x.n}** ${lessonLine(x)}`).join("\n") : "- Nothing beyond what is kept elsewhere."}
${pointers.length ? `\nAlso kept from this play:\n\n${pointers.join("\n")}\n` : ""}`,
  );
  return all.length;
}

const LESSON = /^- \*\*#(\d+)\*\* (.+)$/gm;
/** `lesson lookalikes-01#2`, also as `lesson acme/lookalikes-01#2`. */
const CITED = /\blesson\s+`?(?:([a-z0-9][a-z0-9-]*)\/)?([a-z0-9][a-z0-9-]*)#(\d{1,3})\b/gi;

/** Every lesson the client's plays left, as their files hold them now. */
export function clientLessons(f: Factory, client: string): { id: string; play: string; n: number; text: string }[] {
  const dir = join(clientDir(f, client), "lessons");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((x) => /^[a-z0-9][a-z0-9-]*\.md$/.test(x)).sort().flatMap((file) => {
    const play = file.slice(0, -3);
    return [...(readText(join(dir, file)) ?? "").matchAll(LESSON)].map((m) => ({ id: `${play}#${m[1]}`, play: `${client}/${play}`, n: Number(m[1]), text: m[2]! }));
  });
}

/** The lessons of earlier plays this one says it used, in its research, spec or plan. One that doesn't exist isn't listed. */
export function lessonsUsed(f: Factory, ref: PlayRef): { id: string; play: string; text: string }[] {
  const text = ["research.md", "spec.md", "plan.md"].map((x) => readText(join(playDir(f, ref), x)) ?? "").join("\n");
  const cited = new Set([...text.matchAll(CITED)].filter((m) => !m[1] || m[1].toLowerCase() === ref.client).map((m) => `${m[2]!.toLowerCase()}#${Number(m[3])}`));
  return cited.size ? clientLessons(f, ref.client).filter((x) => cited.has(x.id) && x.play !== refString(ref)) : [];
}
