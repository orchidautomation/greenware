import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writeAtomic } from "./fsutil.ts";
import { plannerText } from "./gate-decisions.ts";
import { canonical } from "./integrity.ts";
import { type Kept, type KeptChange, keptChanges, loadKept, settledAsKept } from "./kept.ts";
import { asList, foldName, saysNothing } from "./lenient.ts";
import { type PathTrigger, pathTriggers, planGraph, resolvePathNode } from "./plan-graph.ts";
import { oneLine } from "./reasons.ts";
import { clarifyAnswers, loadRequirements } from "./requirements.ts";
import { Breakdown, type StageId } from "./schemas.ts";
import { ANSWERS_NOT_TESTED, PLAN_DEVIATIONS, section } from "./validate.ts";

/**
 * Everything the person asked for or agreed to is in the plan, or Gate A names it as left out (ORCHID-744). In a
 * rehearsal the person agreed in Clarify that the play also lists end users who left; the plan dropped that, and neither
 * gate said so.
 *
 * The engine makes the list: each sentence of the idea, how Decompose read it, and each question the person settled.
 * Research, Spec and Plan each state, for every item, where it is or that it is left out and why, under `agreed` in the
 * JSON file they already write. The engine checks that no item is missing from the statement and that a named place
 * exists. Whether that place really does what the person asked is theirs to judge: nothing here compares their words with
 * the plan's.
 */
export interface AgreedItem {
  /** `idea-1`, `reading-job`, `reading-trigger`, `reading-result-1`, or the question's own `Q3`. */
  id: string;
  from: "idea" | "reading" | "answer" | "default";
  /** The words themselves, on one line. */
  said: string;
  /** The question it answers. */
  asked?: string;
}

/** The stages that state it, and the files each does it in. */
const STATED = {
  research: { file: "requirements.json", prose: "research.md" },
  spec: { file: "contract.json", prose: "spec.md" },
  plan: { file: "prereqs.json", prose: "plan.md" },
} as const;
export type StatingStage = keyof typeof STATED;
export const statesAgreed = (stage: StageId): stage is StatingStage => stage in STATED;

/** A pasted brief can hold a hundred sentences: neighbours are then taken together, and none is dropped. */
const MAX_IDEA_ITEMS = 20;
/** What ends in a full stop inside a sentence. */
const SHORT_FORM = /(?:^|[\s(])(?:e\.g|i\.e|etc|vs|approx|incl|inc|ltd|co|corp|no|dr|mr|mrs|ms|st)\.$/i;

/** The idea, sentence by sentence and line by line. */
export function ideaItems(idea: string): string[] {
  const parts: string[] = [];
  for (const line of idea.split(/\r\n|[\n\r\u2028\u2029]/)) {
    let open = "";
    for (const piece of oneLine(line).replace(/^(?:[-*•]|\d{1,3}[.)])\s+/, "").split(/(?<=[.!?])\s+/)) {
      open = open ? `${open} ${piece}` : piece;
      if (SHORT_FORM.test(open)) continue;
      parts.push(open);
      open = "";
    }
    if (open) parts.push(open);
  }
  const said = parts.filter((p) => /[\p{L}\p{N}]/u.test(p));
  const each = Math.ceil(said.length / MAX_IDEA_ITEMS);
  return each <= 1 ? said : Array.from({ length: Math.ceil(said.length / each) }, (_, i) => said.slice(i * each, (i + 1) * each).join(" "));
}

const readOr = <T>(dir: string, file: string, parse: (raw: unknown) => T, instead?: string): T | null => {
  try {
    return parse(JSON.parse(instead ?? readFileSync(join(dir, file), "utf8")));
  } catch {
    return null; // missing or broken: the stage that owns the file answers for it
  }
};

function readingOf(dir: string, kept: Kept | null): Breakdown | null {
  if (kept?.reading === undefined) return readOr(dir, "breakdown.json", (raw) => Breakdown.parse(raw));
  try {
    return Breakdown.parse(JSON.parse(kept.reading));
  } catch {
    return null;
  }
}

/** The list of what the person asked for or agreed to, as gw saved it at the time (kept.ts), whatever the files say now. Defaults count when the person took them, not when an agent assumed them. */
export function agreedItems(dir: string, idea: string, kept: Kept | null = loadKept(dir)): AgreedItem[] {
  const reading = readingOf(dir, kept);
  const questions = settledAsKept(dir, kept);
  const settled = clarifyAnswers(dir, questions);
  return [
    ...ideaItems(idea).map((said, i): AgreedItem => ({ id: `idea-${i + 1}`, from: "idea", said })),
    ...(reading
      ? [
          { id: "reading-job", from: "reading" as const, said: oneLine(reading.job) },
          { id: "reading-trigger", from: "reading" as const, said: oneLine(reading.trigger) },
          ...reading.destinations.map((d, i) => ({ id: `reading-result-${i + 1}`, from: "reading" as const, said: oneLine(d) })),
        ]
      : []),
    ...questions.flatMap((q): AgreedItem[] => {
      const a = settled.get(q.id);
      return a ? [{ id: q.id, from: a.byDefault ? "default" : "answer", said: oneLine(a.said), asked: oneLine(q.question) }] : [];
    }),
  ];
}

// ── What a stage states ─────────────────────────────────────────────────────────────────────────────

const Text = z.string().trim().min(1);
const Entry = z.strictObject({
  items: z.preprocess(asList, z.array(Text).min(1)),
  /** Where it is: names that exist in the stage's own files. */
  where: z.preprocess(asList, z.array(Text).min(1)).optional(),
  /** Why it isn't there. */
  leftOut: Text.optional(),
  /** What this client has no data for, so nothing could do it. */
  outOfReach: Text.optional(),
  /** The person's own words for the part this entry is about, when it isn't the whole item. */
  words: Text.optional(),
});
type Entry = z.infer<typeof Entry>;

const EXAMPLE = '"agreed":[{"items":["idea-1","reading-job"],"where":["<name>"]},{"items":["Q3"],"where":["<name>"]},{"items":["Q3"],"words":"<the part of their answer that is left out>","leftOut":"<why>"},{"items":["Q4"],"outOfReach":"<what this client has no data for>"}]';

/** Sections that say a thing is not done, not tested, or done another way: naming one says nothing about where it is. */
const noPlaces = (): string[] => ["## Out of scope", ANSWERS_NOT_TESTED, PLAN_DEVIATIONS];

const cites = (text: string, id: string) => new RegExp(`(?<![\\w-])${id}(?![\\w-])`).test(text);
const listed = (names: readonly string[], max = 40) => `${names.slice(0, max).join(", ")}${names.length > max ? ` and ${names.length - max} more` : ""}`;

interface Places {
  /** Whether a name in the stage's own files is meant, however it is written. */
  has: (name: string) => boolean;
  /** What an error offers. */
  choices: string;
}

const named = (x: unknown): string[] => (Array.isArray(x) ? x : []).flatMap((e) => (e && typeof e === "object" ? [(e as Record<string, unknown>).name, (e as Record<string, unknown>).key, (e as Record<string, unknown>).id].filter((n): n is string => typeof n === "string") : []));

/** The places a stage can name: a requirement's key, an assertion's id, or what the plan builds, asks for or needs. */
function places(dir: string, stage: StatingStage): Places {
  const among = (names: string[], what: string): Places => ({ has: (n) => names.some((x) => foldName(x) === foldName(n)), choices: `${what}${names.length ? ` (${listed(names)})` : ""}` });
  if (stage === "research") return among(loadRequirements(dir)?.requirements.map((r) => r.key) ?? [], "a requirement's key");
  const raw = readOr(dir, STATED[stage].file, (x) => x as Record<string, unknown>) ?? {};
  if (stage === "spec") return among((Array.isArray(raw.assertions) ? raw.assertions : []).flatMap((a: { id?: unknown } | null) => (typeof a?.id === "string" ? [a.id] : [])), "an assertion's id");
  const triggers = (Array.isArray(raw.triggers) ? raw.triggers : []).filter((t): t is PathTrigger => typeof t?.name === "string" && typeof t?.type === "string");
  const nodes = planGraph(dir)?.graph.nodes ?? [];
  // Read only for a name that isn't written as the plan has it: every screen at Gate A comes by here.
  let scope: Parameters<typeof resolvePathNode>[1] | undefined;
  const rest = [...named(raw.triggers), ...named(raw.audiences), ...named(raw.fields), ...named(raw.signals), ...named(raw.external), ...named(raw.decisions), ...(Array.isArray(raw.existingTables) ? raw.existingTables.filter((x): x is string => typeof x === "string") : [])];
  const own = among([...new Set([...nodes.map((n) => n.name), ...rest])], "a step in the ## Graph table, or a trigger, audience, field, signal, to-do or decision in prereqs.json");
  return { ...own, has: (n) => own.has(n) || resolvePathNode(n, (scope ??= { nodes, ...pathTriggers(dir, triggers) })).kind !== "none" };
}

/** Why `name` is no place for `ids` in the stage's files, or null when it is one. */
function noPlace(name: string, ids: readonly string[], prose: { file: string; text: () => string }, at: Places): string | null {
  if (!/^#/.test(name)) return at.has(name) ? null : `${JSON.stringify(name)} is nowhere in ${prose.file} or its JSON file. Name ${at.choices}, or a heading of ${prose.file} whose text names the item by its id`;
  if (noPlaces().includes(name)) return `${JSON.stringify(name)} isn't a place: what stands there isn't done as they said. Use "leftOut" with the reason, or name where it is`;
  const text = section(prose.text(), name);
  if (!text) return `${prose.file} has no heading ${JSON.stringify(name)} with text under it`;
  const absent = ids.filter((id) => !cites(text, id));
  return absent.length ? `${JSON.stringify(name)} in ${prose.file} doesn't name ${absent.join(", ")}: write the id there, beside what it is about` : null;
}

export const inQuotes = (text: string) => `"${text.replace(/"/g, "'")}"`;

const LIST_ITEM = /^(\s*)(?:[-*+]|\d{1,3}[.)])\s+/;
const TABLE_RULE = /^\s*\|?[\s:|-]+\|?\s*$/;
const HEADING = /^(#{1,6})\s/;
/** A line of its own in bold is a heading to whoever reads it: the lowest one. */
const BOLD_LINE = /^\s*(\*\*|__)(?:(?!\1).)+\1:?\s*$/;

/** The headings a heading stands under. */
function headingsAbove(text: string, heading: string): string[] {
  const above: string[] = [];
  for (const line of text.split("\n")) {
    const level = HEADING.exec(line)?.[1]!.length;
    if (!level) continue;
    while (above.length && HEADING.exec(above.at(-1)!)![1]!.length >= level) above.pop();
    if (line.trim() === heading.trim()) return above.map(oneLine);
    above.push(line);
  }
  return [];
}

/**
 * Everything under a heading that names an item by its id, each whole and with all it hangs on, on one line: "Not built
 * in this version." above a list says more about the item than its own line does. That is every heading it stands under,
 * bold lines included, the text under those, the list items and the table head above it, and the text right after it.
 * Only a line that ends in ":" and leads into another list is about that list alone.
 */
function aboutItem(text: string, id: string, above: readonly string[] = []): string[] {
  interface Block { kind: "heading" | "item" | "row" | "prose"; level: number; indent: number; lines: string[]; first: boolean }
  const blocks: Block[] = [];
  let open = false;
  for (const line of text.split("\n")) {
    const level = HEADING.exec(line)?.[1]!.length ?? (BOLD_LINE.test(line) && !open ? 7 : 0);
    const kind = level ? "heading" : LIST_ITEM.test(line) ? "item" : /^\s*\|/.test(line) ? "row" : "prose";
    if (!line.trim()) open = false;
    else if (kind === "prose" && open && blocks.at(-1)!.kind !== "heading" && blocks.at(-1)!.kind !== "row") blocks.at(-1)!.lines.push(line);
    else {
      blocks.push({ kind, level, indent: LIST_ITEM.exec(line)?.[1]!.length ?? 0, lines: [line], first: !open || blocks.at(-1)?.kind !== kind });
      open = true;
    }
  }
  const words = (b: Block) => oneLine(b.lines.join(" ").replace(LIST_ITEM, ""));
  const listed = (b: Block | undefined) => b?.kind === "item" || b?.kind === "row";
  return blocks.flatMap((b, at) => {
    if (!cites(b.lines.join("\n"), id)) return [];
    // What it stands under, outermost first: each heading with its text, then the items or the table head above it.
    let lead: Block[] = [];
    for (const [i, x] of blocks.slice(0, at + 1).entries()) {
      if (x.kind === "heading") {
        const from = lead.findIndex((y) => y.kind === "heading" && y.level >= x.level);
        lead = lead.slice(0, from >>> 0).filter((y) => !listed(y));
      } else if (x.kind === "prose") {
        lead = lead.filter((y) => !listed(y));
        const next = blocks.slice(i + 1).findIndex((y) => !listed(y)) >>> 0;
        if (x !== b && listed(blocks[i + 1]) && /:\W*$/.test(words(x)) && at > i + next) continue;
      } else if (x.kind === "item") lead = lead.filter((y) => y.kind !== "row" && (y.kind !== "item" || y.indent < x.indent));
      else if (x.first) lead = lead.filter((y) => !listed(y));
      else if (x !== b) continue;
      if (x !== b) lead.push(x);
    }
    const rest = blocks.slice(at + 1);
    // A heading that names it is about all that follows.
    const under = b.kind === "heading" ? rest.slice(0, rest.findIndex((x) => x.kind === "heading" && x.level <= b.level) >>> 0) : [];
    const after = listed(b) ? rest.findIndex((x) => !listed(x)) : 0;
    const then = b.kind !== "heading" && rest[after]?.kind === "prose" && !listed(rest[after + 1]) ? [rest[after]!] : [];
    return [[...above, ...[...lead, b, ...under, ...then].filter((x) => !TABLE_RULE.test(x.lines[0]!)).map(words)].join(" ")];
  });
}

type State = { where: string[] } | { leftOut: string } | { outOfReach: string };
interface Said {
  items: AgreedItem[];
  words?: string;
  state: State;
}
export interface Statement {
  /** Each entry that can be relied on. */
  said: Said[];
  /** Items no such entry is about. */
  missing: AgreedItem[];
  /** What the stage must put right, in words for its agent. */
  errors: string[];
  /** The stage's own document. */
  text: () => string;
}

const flat = (s: string) => oneLine(s).toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"');

/** What a stage states about each item, checked. Null when its file has no `agreed` at all, as every older play's, or can't be read. */
export function statement(dir: string, stage: StatingStage, items: readonly AgreedItem[], kept: Kept | null = loadKept(dir)): Statement | null {
  const { file, prose } = STATED[stage];
  // An earlier stage's, as it was when gw accepted it: a later stage can break the file it is in.
  const raw = (stage !== "plan" && kept?.stated[stage]) || readOr(dir, file, (x) => (x && typeof x === "object" ? (x as { agreed?: unknown }).agreed : undefined));
  if (raw === undefined || raw === null) return null;
  const errors: string[] = [];
  const said: Said[] = [];
  const at = places(dir, stage);
  // For a heading only, for the same reason.
  let text: string | undefined;
  const written = () => (text ??= existsSync(join(dir, prose)) ? readFileSync(join(dir, prose), "utf8") : "");
  for (const [i, x] of (Array.isArray(raw) ? raw : [raw]).entries()) {
    const where = `${file}: agreed[${i}]`;
    const r = Entry.safeParse(x);
    if (!r.success) {
      errors.push(`${where}: ${r.error.issues.map((e) => `${e.path.join(".") || "entry"}: ${e.message}`).join("; ")}. Example: ${EXAMPLE}`);
      continue;
    }
    const e = r.data;
    const wrong = entryProblems(e, items, (name) => noPlace(name, e.items, { file: prose, text: written }, at));
    errors.push(...wrong.map((w) => `${where}: ${w}`));
    if (wrong.length) continue;
    said.push({
      items: e.items.map((id) => items.find((y) => y.id === id)!),
      ...(e.words ? { words: e.words } : {}),
      state: e.where ? { where: e.where } : e.leftOut ? { leftOut: e.leftOut } : { outOfReach: e.outOfReach! },
    });
  }
  const whole = (item: AgreedItem) => said.filter((s) => !s.words && s.items.includes(item));
  const missing = items.filter((item) => !whole(item).length);
  // An entry that is wrong already has its own error; one item is not named twice for it.
  const tried = new Set((Array.isArray(raw) ? raw : [raw]).flatMap((x) => { const r = Entry.safeParse(x); return r.success && !r.data.words ? r.data.items : []; }));
  const untold = missing.filter((x) => !tried.has(x.id));
  const partly = untold.filter((item) => said.some((s) => s.items.includes(item)));
  for (const item of partly) errors.push(`${file}: "agreed" is about only a part of ${item.id} (${short(item.said)}): add an entry for ${item.id} without "words" that says where the rest is`);
  const silent = untold.filter((x) => !partly.includes(x));
  if (silent.length) errors.push(`${file}: "agreed" doesn't say what became of ${silent.map((x) => `${x.id} (${short(x.said)})`).join(", ")}: the person asked for or agreed to each. Say where it is ("where"), or that it is left out and why ("leftOut")`);
  for (const item of items) {
    const kinds = new Set(whole(item).map((s) => ("where" in s.state ? "where" : "out")));
    if (kinds.size > 1) errors.push(`${file}: "agreed" says both where ${item.id} is and that it is left out. If only a part is left out, quote that part of their words in "words"`);
  }
  return { said, missing, errors, text: written };
}

const short = (s: string) => `"${s.length > 80 ? `${s.slice(0, 79)}…` : s}"`;

function entryProblems(e: Entry, items: readonly AgreedItem[], place: (name: string) => string | null): string[] {
  const out: string[] = [];
  const unknown = e.items.filter((id) => !items.some((x) => x.id === id));
  if (unknown.length) out.push(`${unknown.join(", ")} ${unknown.length === 1 ? "isn't" : "aren't"} on the list of what the person agreed to (${listed(items.map((x) => x.id))})`);
  const ways = [e.where, e.leftOut, e.outOfReach].filter((x) => x !== undefined).length;
  if (ways !== 1) out.push(`give exactly one of "where", "leftOut" and "outOfReach"`);
  for (const [key, reason] of [["leftOut", e.leftOut], ["outOfReach", e.outOfReach]] as const) {
    if (reason !== undefined && (saysNothing(reason) || (reason.match(/[\p{L}\p{N}]+/gu) ?? []).length < 3)) out.push(`"${key}" needs a reason the person can follow, in a sentence`);
  }
  if (e.words) {
    const item = items.find((x) => x.id === e.items[0]);
    if (e.items.length > 1) out.push(`"words" quotes a part of one item: give each of ${e.items.join(", ")} its own entry`);
    else if (item && !flat(item.said).includes(flat(e.words))) out.push(`"words" must be the person's own words, copied from ${item.id} (${short(item.said)})`);
  }
  if (!unknown.length) out.push(...(e.where ?? []).flatMap((name) => place(name) ?? []));
  return out;
}

/** What a stage that just ran must put right in its statement. A file that is missing or can't be read is its own checks' to report. */
export function agreedErrors(dir: string, stage: StatingStage, idea: string): string[] {
  const { file } = STATED[stage];
  if (!readOr(dir, file, (x) => (x && typeof x === "object" ? x : null))) return [];
  const items = agreedItems(dir, idea);
  // What it wrote just now, not what gw saved the last time it ran.
  const s = statement(dir, stage, items, null);
  return s ? s.errors : [`${file}: "agreed" is missing: for each thing the person asked for or agreed to (${items.map((x) => x.id).join(", ")}), say where it is, or that it is left out and why. Example: ${EXAMPLE}`];
}

/** The list as a stage's prompt shows it, with what the stages before said about an item that isn't simply there. */
export function agreedForPrompt(dir: string, stage: StatingStage, idea: string): string {
  const items = agreedItems(dir, idea);
  const before = (["research", "spec"] as const).slice(0, stage === "plan" ? 2 : stage === "spec" ? 1 : 0).map((s) => ({ s, said: statement(dir, s, items)?.said ?? [] }));
  return items
    .map((x) => {
      const what = { idea: "their idea", reading: "how the idea was read", answer: "their answer", default: "a default they took" }[x.from];
      const out = before.flatMap(({ s, said }) => said.filter((y) => y.items.includes(x) && !("where" in y.state)).map((y) => `${s === "research" ? "Research" : "Spec"} says ${y.words ? `of ${inQuotes(y.words)} ` : ""}${"leftOut" in y.state ? `it is left out: ${(oneLine(y.state.leftOut))}` : `it is out of reach: ${(oneLine((y.state as { outOfReach: string }).outOfReach))}`}`));
      return `- \`${x.id}\` (${what}): ${inQuotes(x.said)}${x.asked ? `, asked: ${inQuotes(x.asked)}` : ""}${out.length ? `. ${out.join(". ")}` : ""}`;
    })
    .join("\n");
}

export const AGREED_PROMPT = Object.fromEntries(
  Object.entries({
    research: "a requirement's `key`",
    spec: "an assertion's `id`",
    plan: "a step of the `## Graph` table, or a trigger, audience, field, signal, to-do or decision in `prereqs.json`, by its name, key or id",
  }).map(([stage, place]) => [stage, { ...STATED[stage as StatingStage], place }]),
) as Record<StatingStage, { file: string; prose: string; place: string }>;

/**
 * What a recorded stage (ScriptedRunner) states: everything at the first place it has, unless the recording has a
 * statement of its own. `"agreed": null` in a recording leaves it out, as an older gw's stages did.
 */
export function statedByRecording(dir: string, stage: StatingStage, idea: string): void {
  const { file } = STATED[stage];
  const raw = readOr(dir, file, (x) => (x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : null));
  if (!raw || "agreed" in raw) return;
  const first = stage === "research" ? loadRequirements(dir)?.requirements[0]?.key : stage === "spec" ? named(raw.assertions)[0] : (planGraph(dir)?.graph.nodes[0]?.name ?? named(raw.triggers)[0]);
  if (first) writeAtomic(join(dir, file), `${JSON.stringify({ ...raw, agreed: [{ items: agreedItems(dir, idea).map((x) => x.id), where: [first] }] }, null, 2)}\n`);
}

// ── Gate A ───────────────────────────────────────────────────────────────────────

/** What the plan says isn't in it. `words`: the part of the one item it quotes, when it isn't about all of it. */
export interface NotIn {
  items: AgreedItem[];
  words?: string;
  reason: string;
}
/** A heading the plan names for an item, with what stands there about it. Whether that means it is done is the person's to read. */
export interface UnderHeading {
  item: AgreedItem;
  heading: string;
  /** Whole, with what leads into it: a heading further down, the list item it stands under, the head of its table. */
  text: string;
}
/** An item Research or Spec said isn't there, which the plan names a place for. */
export interface Disputed {
  item: AgreedItem;
  words?: string;
  stage: "research" | "spec";
  says: "leftOut" | "outOfReach";
  reason: string;
  /** What the plan names for it. */
  places: string[];
}

/**
 * What became of everything the person asked for or agreed to, as data: each item whole. What a person reads of it is
 * in agreed-words.ts.
 */
export interface AgreedAtGate {
  /** `unchecked`: the plan has no statement. `all`: it names a place for every item, and there is nothing else to show. */
  state: "unchecked" | "all" | "some";
  total: number;
  /** Items the plan names a place for that isn't only a heading, with no part of them left out and no earlier stage saying otherwise. */
  placed: number;
  leftOut: NotIn[];
  outOfReach: NotIn[];
  underHeading: UnderHeading[];
  disputed: Disputed[];
  /** Items the plan doesn't account for: agreed to since, or the statement was changed by hand. */
  unsaid: AgreedItem[];
  /** Earlier stages whose statement gw no longer has, so nobody can say whether they left something out. */
  unstated: ("research" | "spec")[];
  /** What the play's files say differently from what gw saved when the person agreed to it. Everything above is what gw saved. */
  changedSince: KeptChange[];
}

/**
 * What Gate A shows as agreed to, for the approval's hash: the reading, and each question the person settled with its text
 * and its answer. Null when the plan has no statement, as an older one's. The idea isn't here: nothing changes it.
 * `instead`: as gateFingerprint has it, for a plan that isn't in the folder yet.
 */
export function agreedBasis(dir: string, instead: Record<string, string> = {}): Record<"breakdown.json" | "questions.json", string> | null {
  const stated = readOr(dir, STATED.plan.file, (x) => (x as { agreed?: unknown } | null)?.agreed, instead[STATED.plan.file]);
  if (stated === undefined || stated === null) return null;
  const kept = loadKept(dir);
  const reading = readingOf(dir, kept);
  return {
    "breakdown.json": canonical(reading && [reading.job, reading.trigger, reading.destinations]),
    // Not by the play's events, which say who took a default: they aren't on every computer the approval is checked on.
    "questions.json": canonical(settledAsKept(dir, kept).filter((x) => x.source === "human" && x.status !== "open").map((x) => [x.id, x.question, x.answer ?? null, x.answeredBy ?? null])),
  };
}

const isHeading = (name: string) => name.startsWith("#");
const notIn = (s: Said, key: "leftOut" | "outOfReach"): NotIn[] =>
  key in s.state ? [{ items: s.items, ...(s.words ? { words: s.words } : {}), reason: plannerText((s.state as Record<string, string>)[key]!) }] : [];

/** What became of each item, for Gate A. */
export function agreedAtGate(dir: string, idea: string): AgreedAtGate {
  const kept = loadKept(dir);
  const items = agreedItems(dir, idea, kept);
  const changedSince = kept ? keptChanges(dir, { stage: "gate_a", clarifyRounds: 1 }, kept) : [];
  const none = { total: items.length, placed: 0, leftOut: [], outOfReach: [], underHeading: [], disputed: [], unsaid: [], unstated: [], changedSince };
  const plan = statement(dir, "plan", items);
  if (!plan) return { state: "unchecked", ...none };
  const outs = plan.said.filter((s) => !("where" in s.state));
  const placesOf = (item: AgreedItem) => [...new Set(plan.said.flatMap((s) => ("where" in s.state && s.items.includes(item) ? s.state.where : [])))];
  const underHeading = items.flatMap((item) => placesOf(item).filter(isHeading).flatMap((heading) => aboutItem(section(plan.text(), heading), item.id, headingsAbove(plan.text(), heading)).map((text) => ({ item, heading, text }))));
  // The plan says the same of it, or of all of it: then its own words are shown, and nobody disagrees.
  const agrees = (item: AgreedItem, words?: string) => outs.some((o) => o.items.includes(item) && (!o.words || (words !== undefined && flat(o.words).includes(flat(words)))));
  const earlier = (["research", "spec"] as const).map((stage) => ({ stage, stated: statement(dir, stage, items, kept) }));
  const unstated = earlier.flatMap(({ stage, stated }) => (stated || kept?.stated[stage] === null ? [] : [stage]));
  const disputed = earlier.flatMap(({ stage, stated }) =>
    (stated?.said ?? []).flatMap((s) =>
      (["leftOut", "outOfReach"] as const).flatMap((says) =>
        notIn(s, says).flatMap(({ words, reason }) =>
          s.items.filter((item) => placesOf(item).length && !agrees(item, words)).map((item): Disputed => ({ item, ...(words ? { words } : {}), stage, says, reason, places: placesOf(item) })),
        ),
      ),
    ),
  );
  const placed = items.filter((x) => placesOf(x).some((name) => !isHeading(name)) && !plan.missing.includes(x) && !outs.some((o) => o.items.includes(x)) && !disputed.some((d) => d.item === x)).length;
  return {
    ...none,
    state: placed === items.length && !underHeading.length && !unstated.length && !changedSince.length ? "all" : "some",
    placed,
    leftOut: plan.said.flatMap((s) => notIn(s, "leftOut")),
    outOfReach: plan.said.flatMap((s) => notIn(s, "outOfReach")),
    underHeading,
    disputed,
    unsaid: plan.missing,
    unstated,
  };
}
