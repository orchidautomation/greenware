import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Factory, PACKAGE_ROOT } from "./factory.ts";
import { nowIso, readText, writeAtomic } from "./fsutil.ts";
import { keyedHash } from "./integrity.ts";
import { errorShown } from "./plan-text.ts";
import { peopleIn } from "./private-data.ts";
import type { StageId } from "./schemas.ts";
import { CLAY_ID, HIDDEN, UUID } from "./secrets.ts";

/**
 * What a step or Clay says when something fails can hold the record it failed on: a contact's email, name or phone
 * (ORCHID-744). So no file git takes repeats it. They name the step, the kind of error, how many rows and the run; the
 * words themselves stay in this file of the play, which git ignores and only `gw` writes. `gw show` and Build's prompt
 * read them from there, and another computer, which has no such file, says where they are.
 */
export const ERRORS_FILE = join(".greenware", "errors.jsonl");

/** One thing kept: what a step (or, without `node`, a whole run; with `item`, one item of a Repeat) stopped with, the words Verify said it had to stop with, or what Clay said of a draft, by `of`. */
type Kept = { at: string; run: string; node?: string; step?: string; item?: number; error: string } | { at: string; run: string; node: string; says: string } | { at: string; of: string; clay: string[] };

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

/** Each error in a step's `errors`, or in a run's or an item's `error`. */
const eachSaid = (errors: unknown): string[] => (Array.isArray(errors) ? errors : [errors]).flatMap((e: unknown) => {
  if (e === undefined || e === null) return [];
  const message = typeof e === "string" ? e : (e as { message?: unknown }).message;
  return [typeof message === "string" ? message : JSON.stringify(e)];
});
/** The text of them all; "" when there is none. */
export const saidBy = (errors: unknown): string => eachSaid(errors).join(" ");

type Row = Record<string, unknown>;
const rowsIn = (x: unknown): Row[] => (Array.isArray(x) ? x.filter((y): y is Row => Boolean(y) && typeof y === "object") : []);
const str = (x: unknown) => (typeof x === "string" && x ? x : undefined);
const num = (x: unknown) => (typeof x === "number" ? x : undefined);

/** The errors in what `runs get` says of a run: the run's own, its steps' and, with --verbose, its Repeats' items'. */
const inRun = (x: Row, run: string): Found[] => [
  ...eachSaid(x.error).map((error) => ({ run, error })),
  ...rowsIn(x.nodes).flatMap((n) => [...inStep(n, run), ...rowsIn(n.entrySteps).flatMap((e, i) => inStep({ nodeId: n.nodeId, nodeName: n.nodeName, ...e }, run, num((e.entryMetadata as Row | undefined)?.index) ?? i))]),
];
/** The errors of one step, or of one item of it. A step that ignores its items' errors is completed, and may list them. */
const inStep = (n: Row, run: string, item?: number): Found[] =>
  [n.errors, (n.mapReduce as Row | undefined)?.errorDetails, (n.mapReduceStats as Row | undefined)?.errorDetails].flatMap(eachSaid).map((error) => ({ run, ...at(n, item), error }));
const at = (n: Row, item: number | undefined) => ({ ...(str(n.nodeId) ? { node: str(n.nodeId) } : {}), ...(str(n.nodeName) ? { step: str(n.nodeName) } : {}), ...(item === undefined ? {} : { item }) });
type Found = Pick<Extract<Kept, { error: string }>, "run" | "node" | "step" | "item" | "error">;

/** Every answer of Clay's that says why a step or an item stopped, by its command. `ids`: the ids the command names. */
const ERRORS_IN: Record<string, (answer: Row, ids: readonly string[], node: string | undefined) => Found[]> = {
  "workflows runs get": (x) => (str(x.runId) ? inRun(x, str(x.runId)!) : []),
  // With --wait it answers with each run as `runs get` does.
  "workflows test-data run": (x) => [...rowsIn(x.runs), ...rowsIn(x.data)].flatMap((y) => { const run = str(y.runId) ?? str(y.workflowRunId) ?? str((y.run as Row | undefined)?.id); return run ? inRun(y, run) : []; }),
  "workflows runs steps": (x, [, run]) => (run ? rowsIn(x.data).flatMap((y) => inStep(y, run, y.stepType === "entry" ? num(y.mapIndex) ?? 0 : undefined)) : []),
  "workflows runs entries": (x, [, run], node) => (run ? rowsIn(x.data).flatMap((y, i) => eachSaid(y.error).map((error) => ({ run, ...at({ nodeId: node }, num(y.index) ?? i), error }))) : []),
};

/** Keeps the errors in an answer of Clay's, whichever command read them (clayx.ts). The same one is kept once. */
export function keepErrors(f: Factory, ref: { client: string; id: string }, command: string, answer: unknown, ids: readonly string[] = [], node?: string): void {
  if (!Object.hasOwn(ERRORS_IN, command) || !answer || typeof answer !== "object") return;
  const found = ERRORS_IN[command]!(answer as Row, ids, node).filter((x) => x.error.trim());
  if (!found.length) return;
  const key = (x: Found) => JSON.stringify([x.run, x.node ?? "", x.item !== undefined, x.error]);
  const have = new Set(read(f, ref).flatMap((x) => ("error" in x ? [key(x)] : [])));
  add(f, ref, found.flatMap((x) => {
    const kept = { ...x, error: errorShown(x.error).slice(0, MOST) };
    if (have.has(key(kept))) return [];
    have.add(key(kept));
    return [{ at: nowIso(), ...kept }];
  }));
}

const errorsIn = (f: Factory, ref: { client: string; id: string }) => read(f, ref).flatMap((x) => ("error" in x ? [x] : []));

/** What a step of this run stopped with, or the run itself; null when this computer doesn't have it. */
export function runError(f: Factory, ref: { client: string; id: string }, run: string, node?: string): string | null {
  const all = errorsIn(f, ref).filter((x) => x.run === run);
  const steps = all.filter((x) => x.item === undefined && x.node !== undefined);
  const first = steps.find((x) => x.node === node) ?? all.find((x) => node !== undefined && x.node === node) ?? steps[0] ?? all[0];
  return first ? all.filter((x) => x.node === first.node && x.item === first.item).map((x) => x.error).join(" ") : null;
}

/** How many of the items a Repeat left out are named to an agent. */
const ITEMS_NAMED = 3;
/** The errors of every run this text names, each with its step, for the agent that has to fix them. */
export const errorsNamedIn = (f: Factory, ref: { client: string; id: string }, text: string): { run: string; step?: string; item?: number; error: string }[] => {
  const all = errorsIn(f, ref).filter((x) => text.includes(x.run));
  const items = new Map<string, number>();
  return all.filter((x) => {
    // The run's own error repeats its step's.
    if (x.node === undefined && x.item === undefined) return !all.some((y) => y.run === x.run && y.node !== undefined);
    if (x.item === undefined) return true;
    const key = JSON.stringify([x.run, x.node]);
    items.set(key, (items.get(key) ?? 0) + 1);
    return items.get(key)! <= ITEMS_NAMED;
  });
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
/** What of those files is compared word for word with the plan, the contract or Clay: never changed. */
const COMPARED = new Set(["line", "statement", "id", "status", "name", "node", "nodeId", "nodeType", "from", "to", "type", "kind", "pathNode", "rowId", "rowIds", "runId", "snapshotId", "workflowId", "workflowName", "functionGroupId", "triggerIds", "claims", "verdict", "area", "severity", "prereq"]);

const RUN_IDS = /^(?:wf|wfr|wfs|wfts|nd|tr|aar)_/;
const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** These texts where each stands by itself, not inside another word. */
const standing = (texts: readonly string[], flags: string) => new RegExp(`(?<![\\p{L}\\p{N}_])(?:${texts.map(escaped).join("|")})(?![\\p{L}\\p{N}_])`, flags);

/** What a person approved, without what an earlier Verify wrote in the contract. */
function approvedText(dir: string): string {
  const text = (name: string) => readText(join(dir, name)) ?? "";
  const words = (x: unknown): string[] => (typeof x === "string" ? [x] : x && typeof x === "object" ? Object.entries(x).flatMap(([k, y]) => (k === "verdictEvidence" ? [] : words(y))) : []);
  let contract: unknown;
  try { contract = JSON.parse(text("contract.json")); } catch { /* there is none yet */ }
  return [text("plan.md"), text("spec.md"), ...words(contract)].join("\n");
}

/** What says nothing of anybody: the names of the draft's steps, and Greenware's own prompts and knowledge files. */
function ownText(dir: string): string {
  let steps: string[] = [];
  try {
    steps = Object.values((JSON.parse(readText(join(dir, "snapshot.json")) ?? "null") as { draftNodes?: Record<string, { name?: unknown }> } | null)?.draftNodes ?? {}).map((n) => String(n?.name ?? ""));
  } catch { /* its own checks refuse it */ }
  return [...steps, (greenwares ??= [join(PACKAGE_ROOT, "prompts", "stages"), join(PACKAGE_ROOT, "knowledge", "synthesis")].flatMap((at) => (existsSync(at) ? readdirSync(at).filter((n) => n.endsWith(".md")).map((n) => readFileSync(join(at, n), "utf8")) : [])).join("\n"))].join("\n");
}
let greenwares: string | undefined;

/** The values an error quotes, such as the 'x' in `KeyError: 'x'`. An apostrophe inside a word opens and closes none. */
const QUOTED = [/(?<![\p{L}\p{N}])'(.+?)'(?![\p{L}\p{N}])/gu, /(?<![\p{L}\p{N}])"(.+?)"(?![\p{L}\p{N}])/gu, /`([^`\n]+)`/g, /\u201c([^\u201d\n]+)\u201d/g];
const quotedIn = (error: string): string[] => QUOTED.flatMap((re) => [...error.matchAll(re)].map((m) => m[1]!.trim()))
  // An id is no person's, and a number is as likely a count.
  .filter((x) => x.length > 1 && /\p{L}|\d{7}/u.test(x) && !CLAY_ID.test(x) && !UUID.test(x) && !RUN_IDS.test(x));

/** What to take out of a text an agent wrote: addresses and phone numbers, and of the kept errors each whole one and each value it quotes. */
function hider(errors: readonly string[], approved: string, own: string): (text: string) => string {
  const theirs = new Set<string>();
  peopleIn(approved, (x) => (theirs.add(x.toLowerCase()), x));
  const known = `${approved}\n${own}`;
  const lower = known.toLowerCase();
  const isKnown = (x: string) => lower.includes(x.toLowerCase()) && standing([x], "iu").test(known);
  const parts = [...new Set(errors.flatMap((x) => [x.trim(), ...quotedIn(x)]))].filter((x) => x && !isKnown(x)).sort((a, b) => b.length - a.length);
  const taken = parts.length ? standing(parts, "gu") : null;
  // Not the mark other files get: in the contract that one stands for a value Build needs, and stops it.
  return (text) => peopleIn(taken ? text.replace(taken, HIDDEN) : text, (x) => (theirs.has(x.toLowerCase()) ? x : HIDDEN));
}

/**
 * As a stage's agent ends, before anything reads what it wrote: takes the addresses and phone numbers, and the errors it
 * read, out of the files git takes. The prompts ask it to name the step, the kind and the run; this holds when it doesn't.
 * A person's name in the agent's own words stays: nothing can tell it from any other word.
 */
export function hideErrorsIn(f: Factory, ref: { client: string; id: string }, stage: StageId): void {
  const names = WRITES[stage];
  if (!names) return;
  if (stage === "verify") takeSays(f, ref);
  const dir = dirname(dirname(pathOf(f, ref)));
  const hide = hider([...new Set(errorsIn(f, ref).map((x) => x.error))], approvedText(dir), ownText(dir));
  const inFolder = (at: string): string[] => (existsSync(at) ? readdirSync(at, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? inFolder(join(at, e.name)) : e.isFile() && /\.(?:md|mmd)$/.test(e.name) ? [join(at, e.name)] : [])) : []);
  const files = [...names.filter((n) => n.includes(".")), ...ALWAYS].map((n) => join(dir, n)).filter((p) => existsSync(p)).concat(names.filter((n) => !n.includes(".")).flatMap((n) => inFolder(join(dir, n))));
  for (const path of files) {
    const text = readFileSync(path, "utf8");
    const next = path.endsWith(".json") ? inJson(text, hide) : hide(text);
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

function inJson(text: string, hide: (text: string) => string): string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return hide(text); // it is refused as it is, and stays on disk until the next attempt
  }
  const walk = (x: unknown): unknown =>
    typeof x === "string" ? hide(x)
      : Array.isArray(x) ? x.map(walk)
        : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, y]) => [k, COMPARED.has(k) ? y : walk(y)])) : x;
  const next = walk(value);
  return JSON.stringify(next) === JSON.stringify(value) ? text : `${JSON.stringify(next, null, 2)}\n`;
}
