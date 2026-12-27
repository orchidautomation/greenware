/**
 * "For next time" (ORCHID-753): what a play taught, listed at Gate B and accepted with it, so the client's later plays
 * start from it. Each thing has one home:
 *
 * - a fact about the client, or an answer the person marked standing: answers.md (recordPrecedent);
 * - an audience the play ran on: audiences.md (recordRecipes);
 * - a choice made for this play, a correction, a problem and how it was solved: clients/<id>/lessons/<play>.md, here.
 *
 * One lessons file per play, so two plays saved at once never change the same one. What a person accepted is in a record
 * gw signs, `plays/<client>/<play>/next-time.json`; the markdown is what people and agents read. Only a line that is in
 * both counts as a lesson: one somebody added to the markdown was never accepted, and one a person took out stays out.
 * Everything here is read from what the play already records; no model writes it. What is kept goes to git, so nothing
 * comes from a file that .gitignore keeps out of it (`asSaved`).
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { writeSignedRecord } from "./artifacts.ts";
import { AUDIENCES_MD, RECIPES_FILE, readRecipesFile, recipesWayOut } from "./audience-recipes.ts";
import { clientDir, type Factory } from "./factory.ts";
import { readText, writeAtomic } from "./fsutil.ts";
import { verifyRecord } from "./integrity.ts";
import { loadPlay, type PlayRef, playDir, readEvents, refString } from "./play.ts";
import { hidePrivate } from "./private-data.ts";
import { loadQuestions } from "./questions.ts";
import { oneLine } from "./reasons.ts";
import { loadApproval } from "./gates.ts";
import { precedentIn, precedentOf } from "./requirements.ts";
import { asSaved, keptOutLine } from "./saved-view.ts";
import { type Approval, NextTimeRecord, type PlayState } from "./schemas.ts";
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
/** An answer as answers.md keeps it. Where it is too long for the list, the list says it was cut. */
const whole = (text: string, max = 400): string => {
  const line = oneLine(text);
  return line.length > max ? `${line.slice(0, max).trimEnd()}… (cut here: the whole answer is ${line.length.toLocaleString("en-US")} characters, and answers.md keeps all of it)` : line;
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

type Accepted = Omit<NextTimeRecord, "mac">;

const acceptedPath = (f: Factory, ref: PlayRef) => join(playDir(f, ref), "next-time.json");

/** The signed record, with only the lessons the markdown still has. Null when Gate B accepted none, or the record isn't one gw signed. */
function accepted(f: Factory, ref: PlayRef): Accepted | null {
  let rec: NextTimeRecord;
  try {
    rec = NextTimeRecord.parse(JSON.parse(readText(acceptedPath(f, ref)) ?? "null"));
    if (rec.play !== refString(ref) || !verifyRecord(f.root, rec)) return null;
  } catch {
    return null;
  }
  const there = new Set((readText(join(f.root, lessonsPath(ref))) ?? "").split("\n"));
  const kept = rec.lessons.filter((x) => there.has(lessonRow(x)));
  return { ...rec, lessons: kept, withdrawn: [...rec.withdrawn, ...rec.lessons.filter((x) => !kept.includes(x))] };
}

const lessonRow = (x: { n: number; line: string }): string => `- **#${x.n}** ${x.line}`;

const page = (id: string, a: Accepted): string => `# For next time: ${a.play}

Accepted with Gate B by ${oneLine(a.by)} on ${a.at.slice(0, 10)}. Use what fits a later play, and name it there as \`lesson ${id}#<number>\`. A line that no longer holds can be deleted, and stays deleted.

${a.lessons.length ? a.lessons.map(lessonRow).join("\n") : "- Nothing beyond what is kept elsewhere."}
${a.pointers.length ? `\nAlso kept from this play:\n\n${a.pointers.join("\n")}\n` : ""}`;

/**
 * Files a save leaves out because they already quote one that is kept out of git: the person named it in .gitignore
 * after Gate B had written this play's lessons, answers and audiences. From the factory's root.
 */
export const alreadyQuoted = (f: Factory, ref: PlayRef): string[] =>
  asSaved(f, ref, (saved) => {
    if (!saved.out.length) return [];
    const dir = `clients/${ref.client}`;
    const lines = (g: Factory) => new Set(taught(g, ref, { a: loadApproval(g, ref, "A"), b: loadApproval(g, ref, "B") }, null).map(lessonLine));
    const rec = accepted(f, ref);
    const [all, seen] = rec ? [lines(f), lines(saved.f)] : [new Set<string>(), new Set<string>()];
    const answered = (x: { key: string; answer: string }) => JSON.stringify([x.key, x.answer]);
    const answers = new Set(precedentIn(saved.f, ref).map(answered));
    return [
      ...([...(rec?.lessons ?? []), ...(rec?.withdrawn ?? [])].some((x) => all.has(x.line) && !seen.has(x.line)) ? [lessonsPath(ref), `plays/${refString(ref)}/next-time.json`] : []),
      ...(precedentIn(f, ref).some((x) => !answers.has(answered(x))) ? [`${dir}/answers.jsonl`, `${dir}/answers.md`] : []),
      ...(saved.without("plan.md") || saved.without("prereqs.json") ? [`${dir}/${RECIPES_FILE}`, `${dir}/${AUDIENCES_MD}`] : []),
    ];
  });

/** The play's lessons for git, as a person accepted them, less those taken out since. Null when nobody accepted any at Gate B, or they are kept out of git. */
export const lessonsPage = (f: Factory, ref: PlayRef): string | null =>
  asSaved(f, ref, (saved) => pageHere(saved.f, ref));

function pageHere(f: Factory, ref: PlayRef): string | null {
  const a = accepted(f, ref);
  return a && existsSync(join(f.root, lessonsPath(ref))) ? page(ref.id, a) : null;
}

/** Everything this play leaves for the next one, each with the file that keeps it. Gate B shows this list before it is approved. */
export const nextTime = (f: Factory, ref: PlayRef, approvals: { a: Approval | null; b: Approval | null }): Lesson[] =>
  asSaved(f, ref, (saved) => taught(saved.f, ref, { a: saved.without("approvals/A.json") ? null : approvals.a, b: saved.without("approvals/B.json") ? null : approvals.b }, accepted(f, ref)));

/** `had`: the play's lessons as accepted before, for their numbers. */
function taught(f: Factory, ref: PlayRef, approvals: { a: Approval | null; b: Approval | null }, had: Accepted | null): Lesson[] {
  const play = loadPlay(f, ref);
  const client = `clients/${ref.client}`;
  const kept: Lesson[] = precedentOf(f, ref).map((x) => ({ kind: "choice", text: `${x.key}: ${whole(x.answer)}`, home: `${client}/answers.md` }));
  // A recipes file gw can't trust takes no new one, so the audience is kept as a lesson then.
  const noRecipes = recipesProblem(f, ref) !== null;
  for (const x of audiencesUsed(f, ref)) {
    const recipe = /^audience\.(?:source|suppression)\./.test(x.key);
    // The plan's reason may cite a recipe: nothing under that name can be relied on then.
    kept.push({ kind: "audience", text: `${x.role}: ${short(x.name, 160)}${x.why ? ` (${short(x.why, 240)})` : ""}${recipe && noRecipes ? ", not recorded as a recipe" : ""}`, home: recipe && !noRecipes ? `${client}/audiences.md` : lessonsPath(ref) });
  }
  const own = [...choices(f, ref, approvals.a, approvals.b), ...corrections(f, ref), ...problems(f, play)].map((x): Lesson => ({ ...x, home: lessonsPath(ref) }));
  // Approved again: a lesson keeps the number later plays name it by, and one a person took out stays out.
  const numbers = new Map(had?.lessons.map((x) => [x.line, x.n]));
  let n = Math.max(0, ...[...(had?.lessons ?? []), ...(had?.withdrawn ?? [])].map((x) => x.n));
  return [...kept, ...own].flatMap((x) => {
    if (x.home !== lessonsPath(ref)) return [x];
    const line = lessonLine(x);
    return had?.withdrawn.some((w) => w.line === line) ? [] : [{ ...x, n: numbers.get(line) ?? ++n }];
  });
}

export const lessonLine = (x: Lesson): string => `${x.kind}: ${x.text}${x.then ? ` → ${x.then}` : ""}`;

const recipesProblem = (f: Factory, ref: PlayRef) => readRecipesFile(join(clientDir(f, ref.client), RECIPES_FILE), f.root).problem;

/** The list as Gate B shows it. Empty when the play taught nothing new. */
export function nextTimeLines(f: Factory, ref: PlayRef, approvals: { a: Approval | null; b: Approval | null }): string[] {
  const found = nextTime(f, ref, approvals);
  const out = asSaved(f, ref, keptOutLine);
  const not = out ? [`  Not kept for next time, because .gitignore keeps it out of git: ${out.split(": what ")[0]}`] : [];
  if (!found.length) return not.map((x) => x.trim());
  const problem = recipesProblem(f, ref);
  return [`For next time: approving Gate B also keeps these for ${ref.client}'s later plays:`, ...found.map((x) => `  ${lessonLine(x)}  [${x.home.split("/").slice(2).join("/")}]`), ...(problem && audiencesUsed(f, ref).length ? [`  No audience is recorded as a recipe: ${problem}. ${recipesWayOut(problem)}`] : []), ...not];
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
  const { by, at } = approvals.b;
  const rec: Accepted = {
    play: refString(ref), by, at,
    lessons: own.map((x) => ({ n: x.n!, line: lessonLine(x) })),
    withdrawn: accepted(f, ref)?.withdrawn ?? [],
    pointers,
  };
  // The markdown last: until it is there, nothing reads as accepted.
  writeSignedRecord(f, acceptedPath(f, ref), "next-time.json", rec);
  writeAtomic(join(f.root, lessonsPath(ref)), page(ref.id, rec));
  return all.length;
}

/** `lesson lookalikes-01#2`, also as `lesson acme/lookalikes-01#2`. */
const CITED = /\blesson\s+`?(?:([a-z0-9][a-z0-9-]*)\/)?([a-z0-9][a-z0-9-]*)#(\d{1,3})\b/gi;

/** The client's plays whose lessons a person accepted, with the page of each as it stands now on this computer. */
export function lessonsPages(f: Factory, client: string): { ref: PlayRef; text: string }[] {
  const dir = join(clientDir(f, client), "lessons");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((x) => /^[a-z0-9][a-z0-9-]*\.md$/.test(x)).sort().flatMap((file) => {
    const ref = { client, id: file.slice(0, -3) };
    const text = pageHere(f, ref);
    return text === null ? [] : [{ ref, text }];
  });
}

/** Every lesson the client's plays left that a person accepted and nobody has taken out. */
export function clientLessons(f: Factory, client: string): { id: string; play: string; n: number; text: string }[] {
  return lessonsPages(f, client).flatMap(({ ref }) => accepted(f, ref)!.lessons.map((x) => ({ id: `${ref.id}#${x.n}`, play: refString(ref), n: x.n, text: x.line })));
}

/** The lessons of earlier plays this one says it used, in its research, spec or plan. One that doesn't exist isn't listed. */
export function lessonsUsed(f: Factory, ref: PlayRef): { id: string; play: string; text: string }[] {
  const text = ["research.md", "spec.md", "plan.md"].map((x) => readText(join(playDir(f, ref), x)) ?? "").join("\n");
  const cited = new Set([...text.matchAll(CITED)].filter((m) => !m[1] || m[1].toLowerCase() === ref.client).map((m) => `${m[2]!.toLowerCase()}#${Number(m[3])}`));
  return cited.size ? clientLessons(f, ref.client).filter((x) => cited.has(x.id) && x.play !== refString(ref)) : [];
}
