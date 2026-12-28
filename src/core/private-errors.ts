import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { KINDS } from "./error-kind.ts";
import { type Factory, PACKAGE_ROOT } from "./factory.ts";
import { nowIso, readText, writeAtomic } from "./fsutil.ts";
import { keyedHash } from "./integrity.ts";
import { errorShown } from "./plan-text.ts";
import type { StageId } from "./schemas.ts";
import { CLAY_ID, HIDDEN, UUID } from "./secrets.ts";

/**
 * What a step or Clay says when something fails can hold the record it failed on: a contact's email, name or phone
 * (ORCHID-744). So no file git takes repeats it. They name the step, the kind of error, how many rows and the run; the
 * words themselves stay in this file of the play, which git ignores and only `gw` writes. `gw show` and Build's prompt
 * read them from there, and another computer, which has no such file, says where they are.
 */
export const ERRORS_FILE = join(".greenware", "errors.jsonl");

/** One thing kept: what a step (or, without `node`, a whole run) stopped with, the words Verify said it had to stop with, or what Clay said of a draft, by `of`. */
type Kept = { at: string; run: string; node?: string; step?: string; error: string } | { at: string; run: string; node: string; says: string } | { at: string; of: string; clay: string[] };

/** A play's folder. play.ts has the same, and imports what imports this. */
const pathOf = (f: Factory, ref: { client: string; id: string }) => join(f.root, "plays", ref.client, ref.id, ERRORS_FILE);

/** The most of one error that is kept. */
const MOST = 4_000;

function read(f: Factory, ref: { client: string; id: string }): Kept[] {
  return (readText(pathOf(f, ref)) ?? "").split("\n").flatMap((line) => {
    try {
      const x = JSON.parse(line) as Record<string, unknown> | null;
      return x && ((typeof x.run === "string" && (typeof x.error === "string" || typeof x.says === "string")) || (typeof x.of === "string" && Array.isArray(x.clay))) ? [x as Kept] : [];
    } catch {
      return []; // an empty line, or one cut short
    }
  });
}

function add(f: Factory, ref: { client: string; id: string }, lines: Kept[]): void {
  if (!lines.length) return;
  const path = pathOf(f, ref);
  mkdirSync(dirname(path), { recursive: true });
  // On a line of its own, whatever a killed process left of the one before.
  appendFileSync(path, `\n${lines.map((x) => `${JSON.stringify(x)}\n`).join("")}`, { mode: 0o600 });
}

/** The text of a step's `errors`, or of a run's `error`; "" when it gives none. */
export const saidBy = (errors: unknown): string => (Array.isArray(errors) ? errors : [errors]).flatMap((e: unknown) => {
  if (e === undefined || e === null) return [];
  const message = typeof e === "string" ? e : (e as { message?: unknown }).message;
  return [typeof message === "string" ? message : JSON.stringify(e)];
}).join(" ");

/** Keeps what the steps of a run stopped with, from Clay's answer to `runs get`. Every read of a run goes through here (clayx.ts). */
export function keepRunErrors(f: Factory, ref: { client: string; id: string }, answer: unknown): void {
  const run = answer as { runId?: unknown; status?: unknown; error?: unknown; nodes?: unknown } | null | undefined;
  if (typeof run?.runId !== "string") return;
  const nodes = (Array.isArray(run.nodes) ? run.nodes : []) as { nodeId?: unknown; nodeName?: unknown; status?: unknown; errors?: unknown }[];
  const found = [
    ...nodes.filter((n) => n?.status === "failed").map((n) => ({ ...(typeof n.nodeId === "string" ? { node: n.nodeId } : {}), ...(typeof n.nodeName === "string" ? { step: n.nodeName } : {}), said: saidBy(n.errors) })),
    ...(run.status === "failed" ? [{ said: saidBy(run.error) }] : []),
  ].filter((x) => x.said.trim());
  if (!found.length) return;
  const key = (x: { run: string; node?: string }) => JSON.stringify([x.run, x.node ?? ""]);
  const have = new Set(read(f, ref).flatMap((x) => ("error" in x ? [key(x)] : [])));
  add(f, ref, found.map(({ said, ...x }) => ({ at: nowIso(), run: run.runId as string, ...x, error: errorShown(said).slice(0, MOST) })).filter((x) => !have.has(key(x))));
}

/** What a step of this run stopped with, or the run itself; null when this computer doesn't have it. */
export function runError(f: Factory, ref: { client: string; id: string }, run: string, node?: string): string | null {
  const all = read(f, ref).flatMap((x) => ("error" in x && x.run === run ? [x] : []));
  return (all.find((x) => node !== undefined && x.node === node) ?? all.find((x) => x.node !== undefined) ?? all[0])?.error ?? null;
}

/** The errors of every run this text names, each with its step, for the agent that has to fix them. */
export const errorsNamedIn = (f: Factory, ref: { client: string; id: string }, text: string): { run: string; step?: string; error: string }[] => {
  const all = read(f, ref).flatMap((x) => ("error" in x && text.includes(x.run) ? [x] : []));
  // The run's own error repeats its step's.
  return all.filter((x) => x.node !== undefined || !all.some((y) => y.run === x.run && y.node !== undefined));
};

/** The words of an error Verify said a step had to stop with; undefined when this computer doesn't have them. */
export const saysOf = (f: Factory, ref: { client: string; id: string }, run: string, node: string): string | undefined =>
  read(f, ref).flatMap((x) => ("says" in x && x.run === run && x.node === node ? [x.says] : [])).at(-1);

/** Keeps what Clay said of one draft. `of`: which one (its snapshot, or the attempt that made it). */
export function keepClayWords(f: Factory, ref: { client: string; id: string }, of: string, words: readonly string[]): void {
  const have = new Set(read(f, ref).flatMap((x) => ("clay" in x && x.of === of ? x.clay : [])));
  const clay = [...new Set(words.map((x) => errorShown(x).slice(0, MOST)))].filter((x) => !have.has(x)).slice(0, 50);
  if (clay.length) add(f, ref, [{ at: nowIso(), of, clay }]);
}

/** Clay's own words about the last draft it found something wrong with; empty when this computer doesn't have them. */
export function clayWords(f: Factory, ref: { client: string; id: string }): string[] {
  const all = read(f, ref).flatMap((x) => ("clay" in x ? [x] : []));
  return all.filter((x) => x.of === all.at(-1)!.of).flatMap((x) => x.clay);
}

/** What a message that names Clay's refusal ends with; `gw show` prints the words when it sees this. */
export const CLAYS_WORDS = "has Clay's own words";
export const clayWordsAt = (ref: { client: string; id: string }): string => `gw show ${ref.client}/${ref.id} ${CLAYS_WORDS}`;

/** What a computer without the file says. */
export const ELSEWHERE = "on the computer that ran the test";

/** What Clay finds wrong with a draft, by the words it uses for it. The first that fits is said, in these words and never in Clay's. */
const WRONG: readonly [RegExp, string][] = [
  [/\b(?:plan|subscription|billing|payment|permission|account|credits?|upgrade|quota|seats?|package|premium|unauthori[sz]ed|forbidden|reconnect)\b/i, "Clay names a plan, an account or a right"],
  [/\b(?:missing|required|requires?|must|needs?|empty|not set|unset|unfinished|has no|have no|no input|lost|does not map|not configured|exactly one)\b/i, "something it needs is missing"],
  [/\b(?:edges?|connected|connect|unwired|unreachable|outgoing|incoming|route|component)\b/i, "a connection between steps is wrong"],
  [/\b(?:invalid|not valid|isn't valid|validation|unknown|no longer|not accept\w*|does not exist|doesn't exist|not found|not in|unsupported|too long|type)\b/i, "a value isn't one Clay takes"],
];
const OTHERWISE = "Clay finds something wrong";
const OURS = new RegExp(`^(?:"[^"]*"(?:, "[^"]*")*: )?(?:${[...WRONG.map(([, x]) => x), OTHERWISE].join("|")})$|^\\d+ more reasons Clay gave are left out here$`);

/** What may stand in a file git takes of one thing Clay said about the draft: the draft's own steps it names, and what is wrong in our words. */
export function reasonShown(said: string, names: readonly string[]): string {
  if (OURS.test(said)) return said;
  let rest = said;
  const at: [number, string][] = [];
  for (const name of [...new Set(names)].filter((n) => n.trim()).sort((a, b) => b.length - a.length)) {
    // A name of one word counts only in quotes: "name" is also an argument.
    const forms = [`"${name}"`, `'${name}'`, `\`${name}\``, `\u201c${name}\u201d`, ...(/\s/.test(name) ? [name] : [])];
    const first = Math.min(...forms.map((x) => { const i = rest.indexOf(x); return i < 0 ? Infinity : i; }));
    if (first === Infinity) continue;
    at.push([first, name.replaceAll('"', "'").replace(/\s+/g, " ").trim()]);
    // As long as it was, so that the other names keep their place.
    for (const x of forms) rest = rest.replaceAll(x, " ".repeat(x.length));
  }
  const steps = at.sort((a, b) => a[0] - b[0]).slice(0, 3).map(([, name]) => `"${name}"`);
  return `${steps.length ? `${steps.join(", ")}: ` : ""}${WRONG.find(([re]) => re.test(rest))?.[1] ?? OTHERWISE}`;
}

/** Tells two reasons of Clay's apart, whatever ids it put in them, without holding a word of either. Undefined in a factory without its secret. */
export function reasonKey(root: string, said: string | undefined): string | undefined {
  return said === undefined ? undefined : keyedHash(root, `clay-reason ${said.replace(/\b[a-z]+_[A-Za-z0-9]{4,}\b/g, "").toLowerCase().trim()}`) ?? undefined;
}

/** What a stage's agent writes in words, by stage, and the files of it. */
const WRITES: Partial<Record<StageId, readonly string[]>> = {
  build: ["build.json", "build.md"],
  verify: ["verification.json", "verification.md"],
  audit: ["audit.json", "audit.md"],
  document: ["deliverables"],
};
const ALWAYS = ["blocked.json", "unchanged.md"];
/** The fields of those files that hold an agent's own words. The others hold ids and names, which stay as they are. */
const PROSE = new Set(["evidence", "fix", "finding", "reason", "why", "note", "notes", "summary", "what", "retestOnly", "blockedReason", "personAction", "error", "line"]);

const WORD = /[\p{L}\p{N}][\p{L}\p{N}@._+'’-]*[\p{L}\p{N}]|[\p{L}\p{N}]/gu;
const PARTS = /[^\p{L}\p{N}]+/u;
const wordsOf = (text: string) => text.match(WORD) ?? [];
const RUN_IDS = /^(?:wf|wfr|wfs|wfts|nd|tr|aar)_/;
const PHONE = /[+(]?\d[\d\s().-]{6,}\d/g;
const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");

let ordinary: Set<string> | undefined;
/** The words of Greenware's own prompts and knowledge files: what is said of any workflow, and of nobody. */
function ordinaryWords(): Set<string> {
  if (ordinary) return ordinary;
  const texts = [join(PACKAGE_ROOT, "prompts", "stages"), join(PACKAGE_ROOT, "knowledge", "synthesis")].flatMap((dir) => (existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith(".md")).map((n) => readFileSync(join(dir, n), "utf8")) : []));
  return (ordinary = new Set(texts.flatMap(knownIn)));
}
const knownIn = (text: string): string[] => wordsOf(text).flatMap((w) => [w, ...w.split(PARTS)]);

/** The words the play's own approved files use. The contract also holds what an earlier Verify wrote, so only what it asks counts. */
function approvedText(dir: string): string {
  const text = (name: string) => readText(join(dir, name)) ?? "";
  const json = (name: string): unknown => { try { return JSON.parse(text(name)); } catch { return undefined; } };
  const asks = ((json("contract.json") as { assertions?: { statement?: unknown; pathNode?: unknown }[] } | undefined)?.assertions ?? []).map((a) => `${a?.statement ?? ""} ${a?.pathNode ?? ""}`);
  const steps = Object.values((json("snapshot.json") as { draftNodes?: Record<string, { name?: unknown }> } | undefined)?.draftNodes ?? {}).map((n) => String(n?.name ?? ""));
  return [text("plan.md"), text("spec.md"), text("prereqs.json"), ...asks, ...steps].join("\n");
}

/** What of these errors an agent may not repeat: each whole, and every word in it that neither the approved files nor Greenware's own texts use. */
function privateParts(errors: readonly string[], approved: string): RegExp | null {
  const known = new Set(knownIn(approved));
  const common = ordinaryWords();
  const isKnown = (w: string) => known.has(w) || common.has(w) || KINDS.has(w) || CLAY_ID.test(w) || UUID.test(w) || RUN_IDS.test(w) || w.length < 2;
  const parts = new Set<string>();
  for (const error of errors) {
    const bare = error.replace(/^\s*(?:[A-Za-z_]\w*\.)*[A-Z]\w*:\s*/, "").trim();
    for (const whole of [error.trim(), bare]) if (whole.length >= 8 && !approved.includes(whole)) parts.add(whole);
    for (const phone of error.match(PHONE) ?? []) parts.add(phone);
    for (const word of wordsOf(error)) {
      if (isKnown(word)) continue;
      parts.add(word);
      for (const part of word.split(PARTS)) if (part.length > 2 && !isKnown(part)) parts.add(part);
    }
    // Two capitalized words can be a name although each is a word of its own ("Mark Rose").
    for (const name of error.match(/(?<![\p{L}\p{N}])\p{Lu}[\p{L}'’-]+(?:\s+\p{Lu}[\p{L}'’-]+)+/gu) ?? []) if (!approved.includes(name)) parts.add(name);
  }
  if (!parts.size) return null;
  const longest = [...parts].sort((a, b) => b.length - a.length).map(escaped);
  return new RegExp(`(?<![\\p{L}\\p{N}_])(?:${longest.join("|")})(?![\\p{L}\\p{N}_])`, "giu");
}

const taken = (text: string, parts: RegExp): string => {
  const out = text.replace(parts, HIDDEN);
  return out === text ? text : out.replace(/…(?:[ \t"'`(),.:;@+-]*…)+/g, HIDDEN);
};

/**
 * As a stage's agent ends, before anything reads what it wrote: takes the errors it read, and the records in them, out of
 * the files git takes. The prompts ask it to name the step, the kind and the run; this holds when it doesn't.
 */
export function hideErrorsIn(f: Factory, ref: { client: string; id: string }, stage: StageId): void {
  const names = WRITES[stage];
  if (!names) return;
  if (stage === "verify") takeSays(f, ref);
  const errors = [...new Set(read(f, ref).flatMap((x) => ("error" in x ? [x.error] : [])))];
  if (!errors.length) return;
  const dir = dirname(dirname(pathOf(f, ref)));
  const parts = privateParts(errors, approvedText(dir));
  if (!parts) return;
  const inFolder = (at: string): string[] => (existsSync(at) ? readdirSync(at, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? inFolder(join(at, e.name)) : e.isFile() && /\.(?:md|mmd)$/.test(e.name) ? [join(at, e.name)] : [])) : []);
  const files = [...names.filter((n) => n.includes(".")), ...ALWAYS].map((n) => join(dir, n)).filter((p) => existsSync(p)).concat(names.filter((n) => !n.includes(".")).flatMap((n) => inFolder(join(dir, n))));
  for (const path of files) {
    const text = readFileSync(path, "utf8");
    const next = path.endsWith(".json") ? inJson(text, parts) : taken(text, parts);
    if (next !== text) writeAtomic(path, next);
  }
}

/** The words of an error Verify declares for a stop that was meant are that error's own: they are checked from the private file. */
function takeSays(f: Factory, ref: { client: string; id: string }): void {
  const path = join(dirname(dirname(pathOf(f, ref))), "verification.json");
  let report: { expectedStops?: unknown } | null;
  try {
    report = JSON.parse(readText(path) ?? "null") as typeof report;
  } catch {
    return; // Verify's checks refuse it
  }
  if (!Array.isArray(report?.expectedStops)) return;
  const found: Kept[] = [];
  const expectedStops = (report.expectedStops as unknown[]).map((x) => {
    const { says, ...rest } = (x ?? {}) as { says?: unknown; runId?: unknown; nodeId?: unknown };
    if (typeof says !== "string" || typeof rest.runId !== "string" || typeof rest.nodeId !== "string") return x;
    found.push({ at: nowIso(), run: rest.runId, node: rest.nodeId, says });
    return rest;
  });
  if (!found.length) return;
  add(f, ref, found);
  writeAtomic(path, `${JSON.stringify({ ...report, expectedStops }, null, 2)}\n`);
}

function inJson(text: string, parts: RegExp): string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return taken(text, parts); // it is refused as it is, and stays on disk until the next attempt
  }
  const walk = (x: unknown, prose: boolean): unknown =>
    typeof x === "string" ? (prose ? taken(x, parts) : x)
      : Array.isArray(x) ? x.map((y) => walk(y, prose))
        : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, y]) => [k, walk(y, prose || PROSE.has(k))])) : x;
  const next = walk(value, false);
  return JSON.stringify(next) === JSON.stringify(value) ? text : `${JSON.stringify(next, null, 2)}\n`;
}
