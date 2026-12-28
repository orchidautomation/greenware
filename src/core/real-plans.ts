/**
 * The real-plan corpus: Gate A plans kept, with client specifics scrubbed, as a regression suite for plan validation
 * and Gate A's checks (ORCHID 566). Hand-made fixtures always fit the rules they were written against; a plan a real
 * planner wrote is what catches a check that is wrong for real plans.
 *
 * An entry is `fixtures/real-plans/<entry>/`:
 * - `play/`: the play folder's plan-stage artifacts (PLAY_FILES and Gate A rulings in feedback/), scrubbed.
 * - `context/`: the parts of the play's `.greenware/context/client/` snapshot validation reads (CONTEXT_FILES), scrubbed.
 * - `expected.json`: what Plan validation (`validateStage("plan", …)`) and Gate A's re-check (`gateAArtifactErrors`)
 *   return for it, as exact error lists, and the verdict history (see {@link Expected}).
 * - `scrub-report.md`: what kinds of values were replaced, how often and where; never the values themselves.
 *
 * The scrub reuses `gw blueprint promote`'s rules (src/core/promote.ts) with two differences: ids keep their shape
 * (`t_synth0001`, `wf_synth0001`) so checks that read ids still run, and the client and play become `client-x` and
 * the entry's name, so the play reference stays a valid one. Adding an entry refuses when the residual check still
 * finds an id, email or scrubbed literal, and when the scrubbed copy's validation errors differ from the original's
 * errors put through the same scrub: the scrub must not change what validation sees.
 *
 * Nothing here reads or writes a factory's state: an entry is made from a play folder a person points at, and the
 * original folder is only read.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { gateAArtifactErrors } from "./gates.ts";
import { answerValues, EMAIL_RE, findLeaks, ID_RE, type IdFormat, MIN_LITERAL, nameFromEmail, rulesFor, Scrubber, type ScrubTerms } from "./promote.ts";
import { DEFAULT_EFFORT, DEFAULT_MODELS, FactoryConfig } from "./schemas.ts";
import { validateStage } from "./validate.ts";

export const CORPUS_DIR = resolve(import.meta.dir, "..", "..", "fixtures", "real-plans");
/** The client every entry is filed under once scrubbed; the play is the entry's name. */
export const CORPUS_CLIENT = "client-x";
/** The play-folder files an entry keeps: what the Plan stage and Gate A read. Absent ones are skipped. */
export const PLAY_FILES = [
  "breakdown.json",
  "questions.json",
  "requirements.json",
  "spec.md",
  "contract.json",
  "plan.md",
  "prereqs.json",
  "workflow.mmd",
  "needs-ruling.md",
  "golive.md",
  "routine.json",
  "audience-counts.json",
  "source-workbook.json",
  "conversion.json",
];
/** Gate A rulings a person wrote (feedback/gate-A-*), which Plan validation reads for ruled deviations. */
const RULING_FILE = /^gate-A-/;
/** The client context files (under `.greenware/context/client/`) validation reads. Absent ones are skipped. */
export const CONTEXT_FILES = ["functions.json", "standards.json", "decisions.jsonl", "workspace.json", "resources.json"];
const CONTEXT_SUBDIR = join(".greenware", "context", "client");

/** A synthetic id with the real one's prefix: `t_synth0001`. Matches the id checks' `<prefix>_[A-Za-z0-9]+`. */
export const synthId: IdFormat = ({ prefix, n }) => `${prefix}_synth${String(n).padStart(4, "0")}`;
const SYNTH_ID = /^[a-z]+_synth\d{4}$/;
/**
 * Clay ids `gw blueprint promote` doesn't scrub, because a blueprint never holds them but a plan's context can: audience
 * field ids, signals, test datasets, users, records, app accounts and activity types (seen in the twin's recorded data).
 */
const EXTRA_ID_RE = /(?<![A-Za-z0-9_])(audf|sig|td|usr|r|aa|at)_[A-Za-z0-9][A-Za-z0-9_-]*/g;

const ENTRY_NAME = /^[a-z0-9][a-z0-9-]*$/;
/** An entry name is a path segment under fixtures/real-plans and the scrubbed play's id: refuse anything else first. */
function assertEntryName(entry: string): void {
  if (!ENTRY_NAME.test(entry)) throw new Error(`entry names are lowercase letters, digits and dashes; got "${entry}"`);
}

const Verdict = z.enum(["pass", "fail"]);
type Verdict = z.infer<typeof Verdict>;
const Verdicts = z.object({ plan: Verdict, gateA: Verdict });
export type Verdicts = z.infer<typeof Verdicts>;

export const Expected = z.object({
  /** What the plan is and why it is in the corpus. */
  summary: z.string().min(1),
  /** `real`: scrubbed from a person's play. `synthetic`: written to reproduce a known failure. */
  origin: z.enum(["real", "synthetic"]),
  /** The issue the entry reproduces, when it was added for one (written "ORCHID 563"). */
  issue: z.string().optional(),
  /** The verdicts the plan got when the entry was added. */
  captured: Verdicts,
  /** Every verdict change since, each with the reason a person gave. The last `to` is the current verdict. */
  verdictChanges: z.array(z.object({ from: Verdicts, to: Verdicts, reason: z.string().min(10) })).default([]),
  /** What `validateStage("plan", …)` returns now: the exact errors. Empty means Plan passes it. */
  plan: z.array(z.string()),
  /** What Gate A's re-check (`gateAArtifactErrors`) returns now. Empty means Gate A would approve its artifacts. */
  gateA: z.array(z.string()),
  /**
   * A fix that is open but not merged: until it lands, these errors (today's) are accepted too. Once the fix makes the
   * plan match `plan`/`gateA`, delete this block.
   */
  knownFailure: z
    .object({ issue: z.string(), pr: z.string(), reason: z.string().min(10), plan: z.array(z.string()), gateA: z.array(z.string()) })
    .optional(),
});
export type Expected = z.infer<typeof Expected>;

export interface Result {
  plan: string[];
  gateA: string[];
}

export const verdictOf = (r: Result): Verdicts => ({ plan: r.plan.length ? "fail" : "pass", gateA: r.gateA.length ? "fail" : "pass" });
const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
const sameResult = (a: Result, b: Result) => sameList(a.plan, b.plan) && sameList(a.gateA, b.gateA);
const verdictLine = (v: Verdicts) => `Plan ${v.plan}, Gate A ${v.gateA}`;

/** The config validation runs under: a new factory's defaults (`gw init`). */
export function corpusConfig(): FactoryConfig {
  return FactoryConfig.parse({ schema: "greenware.factory/v1", models: DEFAULT_MODELS, agents: { effort: DEFAULT_EFFORT }, runner: "scripted", clay: "twin" });
}

/** Run Plan validation and Gate A's re-check on a play folder laid out as a real one (context under .greenware/). */
export function evaluateFolder(dir: string, play: string, config = corpusConfig()): Result {
  return { plan: validateStage("plan", dir, config, play, "workflow"), gateA: gateAArtifactErrors(dir, config, play, "workflow") };
}

export const entryPlay = (entry: string) => `${CORPUS_CLIENT}/${entry}`;

export function listEntries(root = CORPUS_DIR): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root).filter((n) => statSync(join(root, n)).isDirectory()).sort();
}

export function loadExpected(entry: string, root = CORPUS_DIR): Expected {
  assertEntryName(entry);
  return Expected.parse(JSON.parse(readFileSync(join(root, entry, "expected.json"), "utf8")));
}

/** Lay an entry out as a play folder in a temp directory and evaluate it there; the fixture is never written. */
export function evaluateEntry(entry: string, root = CORPUS_DIR): Result {
  assertEntryName(entry);
  const tmp = mkdtempSync(join(tmpdir(), "gw-real-plan-"));
  try {
    const dir = join(tmp, entry);
    cpSync(join(root, entry, "play"), dir, { recursive: true });
    if (existsSync(join(root, entry, "context"))) cpSync(join(root, entry, "context"), join(dir, CONTEXT_SUBDIR), { recursive: true });
    return evaluateFolder(dir, entryPlay(entry));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export type Outcome =
  | { status: "same"; actual: Result }
  | { status: "known_failure"; actual: Result; note: string }
  | { status: "changed"; actual: Result; report: string };

/** The verdict expected.json says the entry has now: the last recorded change, or the captured one. */
export function currentVerdict(e: Expected): Verdicts {
  return e.verdictChanges.at(-1)?.to ?? e.captured;
}

/** Problems with expected.json itself: a verdict that differs from its history, which needs a reason recorded. */
export function expectedProblems(e: Expected): string[] {
  const now = verdictOf(e);
  const recorded = currentVerdict(e);
  if (now.plan === recorded.plan && now.gateA === recorded.gateA) return [];
  return [
    `expected.json says ${verdictLine(now)}, but its verdict history ends at ${verdictLine(recorded)}. A verdict change needs a reason: add {"from": ${JSON.stringify(recorded)}, "to": ${JSON.stringify(now)}, "reason": "<why>"} to verdictChanges (bun scripts/real-plans.ts accept <entry> --reason "<why>" writes it).`,
  ];
}

function listDiff(label: string, expected: string[], actual: string[]): string[] {
  const gone = expected.filter((x) => !actual.includes(x));
  const added = actual.filter((x) => !expected.includes(x));
  return [...gone.map((x) => `  ${label} no longer reports: ${x}`), ...added.map((x) => `  ${label} now reports: ${x}`)];
}

/** Compare an entry's actual result with expected.json. */
export function compare(entry: string, e: Expected, actual: Result): Outcome {
  if (sameResult(actual, e)) return { status: "same", actual };
  if (e.knownFailure && sameResult(actual, e.knownFailure)) {
    return { status: "known_failure", actual, note: `${entry}: still the known failure of ${e.knownFailure.issue} (${e.knownFailure.pr}): ${e.knownFailure.reason}` };
  }
  const before = verdictOf(e);
  const after = verdictOf(actual);
  const verdictChanged = before.plan !== after.plan || before.gateA !== after.gateA;
  const head = verdictChanged ? `${entry}: VERDICT CHANGED ${verdictLine(before)} -> ${verdictLine(after)}` : `${entry}: same verdict (${verdictLine(after)}), different errors`;
  const lines = [head, ...listDiff("Plan", e.plan, actual.plan), ...listDiff("Gate A", e.gateA, actual.gateA)];
  lines.push(
    verdictChanged
      ? `  If the change is intended, record why: bun scripts/real-plans.ts accept ${entry} --reason "<why this plan's verdict should change, and the replan path for plays like it>"`
      : `  If the change is intended: bun scripts/real-plans.ts accept ${entry}`,
  );
  return { status: "changed", actual, report: lines.join("\n") };
}

/** Rewrite expected.json to what the code reports now. A verdict change needs a reason, which is recorded. */
export function accept(entry: string, reason: string | undefined, root = CORPUS_DIR): Expected {
  const e = loadExpected(entry, root);
  const actual = evaluateEntry(entry, root);
  const from = verdictOf(e);
  const to = verdictOf(actual);
  const changed = from.plan !== to.plan || from.gateA !== to.gateA;
  if (changed && !reason?.trim()) throw new Error(`${entry}: the verdict changes (${verdictLine(from)} -> ${verdictLine(to)}); give --reason "<why>"`);
  const next: Expected = { ...e, plan: actual.plan, gateA: actual.gateA, verdictChanges: changed ? [...e.verdictChanges, { from, to, reason: reason!.trim() }] : e.verdictChanges };
  writeExpected(join(root, entry), next);
  return next;
}

function writeExpected(dir: string, e: Expected) {
  writeFileSync(join(dir, "expected.json"), `${JSON.stringify(e, null, 2)}\n`);
}

// ---------------------------------------------------------------------------------------------------------------
// Adding an entry from a play folder.

const ClientYaml = z.object({ id: z.string(), name: z.string().optional(), domain: z.string().optional(), clayWorkspaceId: z.string().nullable().optional(), clayWorkspaceName: z.string().optional() }).passthrough();
const StateJson = z.object({ id: z.string(), client: z.string(), deliverable: z.string().optional(), idea: z.string().optional() }).passthrough();
const QuestionsJson = z.object({ questions: z.array(z.object({ id: z.string(), status: z.string(), answer: z.string().nullish() }).passthrough()) }).passthrough();

const readIf = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");

/** The play-folder files and context files an entry takes from `dir`, as [path relative to dir, path in the entry]. */
export function sourceFiles(dir: string): Array<[from: string, to: string]> {
  const out: Array<[string, string]> = [];
  for (const name of PLAY_FILES) if (existsSync(join(dir, name))) out.push([name, join("play", name)]);
  const feedback = join(dir, "feedback");
  if (existsSync(feedback)) for (const name of readdirSync(feedback).sort()) if (RULING_FILE.test(name)) out.push([join("feedback", name), join("play", "feedback", name)]);
  for (const name of CONTEXT_FILES) if (existsSync(join(dir, CONTEXT_SUBDIR, name))) out.push([join(CONTEXT_SUBDIR, name), join("context", name)]);
  return out;
}

/**
 * What to scrub, read from the play folder alone (it needn't be inside a factory): the client from the context's
 * client.yaml and state.json, answered questions, the people who approved its gates, and every first.last address in
 * its text. `extra` adds literals the rules can't know (a product name, a competitor); `keepAnswers` leaves the named
 * questions' answers as written, for an answer validation reads that holds nothing client-specific.
 */
export function folderTerms(dir: string, opts: { extra?: string[]; keepAnswers?: string[] } = {}): ScrubTerms {
  const state = StateJson.parse(JSON.parse(readFileSync(join(dir, "state.json"), "utf8")));
  const clientYaml = join(dir, CONTEXT_SUBDIR, "client.yaml");
  const client = existsSync(clientYaml) ? ClientYaml.parse(parseYaml(readFileSync(clientYaml, "utf8"))) : null;
  const questions = existsSync(join(dir, "questions.json")) ? QuestionsJson.parse(JSON.parse(readFileSync(join(dir, "questions.json"), "utf8"))).questions : [];
  const keep = new Set(opts.keepAnswers ?? []);
  const answers = questions
    .filter((q) => (q.status === "answered" || q.status === "assumed") && q.answer && !keep.has(q.id))
    .map((q) => ({ question: q.id, values: answerValues(q.answer!) }));
  const people = new Set<string>();
  const approvals = join(dir, "approvals");
  if (existsSync(approvals)) {
    for (const name of readdirSync(approvals)) {
      try {
        const by = (JSON.parse(readFileSync(join(approvals, name), "utf8")) as { by?: unknown }).by;
        if (typeof by === "string" && by.trim()) people.add(by.trim());
      } catch {
        // Not an approval record: nothing to learn from it.
      }
    }
  }
  const texts = [...sourceFiles(dir).map(([from]) => readIf(join(dir, from))), state.idea ?? "", readIf(join(dir, "idea.md")), readIf(join(dir, CONTEXT_SUBDIR, "CLAUDE.md"))];
  for (const text of texts) for (const m of text.matchAll(EMAIL_RE)) {
    const name = nameFromEmail(m[0]);
    if (name) people.add(name);
  }
  const literals = [client?.name, client?.id, state.client, client?.clayWorkspaceName, client?.clayWorkspaceId ?? undefined, ...(opts.extra ?? [])];
  return {
    answers,
    clientNames: [...new Set(literals.filter((x): x is string => !!x && x.trim().length >= MIN_LITERAL).map((x) => x.trim()))].filter((x) => !new RegExp(`^${ID_RE.source}$`).test(x)),
    domains: client?.domain ? [client.domain] : [],
    playId: state.id,
    people: [...people],
  };
}

/** Every string in a JSON value, keys included: the text a leak check reads (JSON escapes would hide a quoted value). */
function jsonStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) jsonStrings(v, out);
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) (out.push(k), jsonStrings(v, out));
  return out;
}

/** A JSON value with every string (keys too) put through `f`. */
function mapJson(value: unknown, f: (s: string) => string): unknown {
  if (typeof value === "string") return f(value);
  if (Array.isArray(value)) return value.map((v) => mapJson(v, f));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [f(k), mapJson(v, f)]));
  return value;
}

const isJson = (name: string) => name.endsWith(".json");
const isJsonl = (name: string) => name.endsWith(".jsonl");

/** A file's text as the leak check reads it: JSON as its unescaped strings, anything else as written. */
export function leakText(name: string, text: string): string {
  if (isJson(name)) return jsonStrings(JSON.parse(text)).join("\n");
  if (isJsonl(name)) return text.split("\n").filter((l) => l.trim()).flatMap((l) => jsonStrings(JSON.parse(l))).join("\n");
  return text;
}

function scrubFile(s: Scrubber, name: string, text: string): string {
  const f = (x: string) => s.scrub(x, name);
  if (isJson(name)) return `${JSON.stringify(mapJson(JSON.parse(text), f), null, 2)}\n`;
  if (isJsonl(name)) return text.split("\n").map((l) => (l.trim() ? JSON.stringify(mapJson(JSON.parse(l), f)) : l)).join("\n");
  return f(text);
}

/** What the residual check finds in scrubbed text: findLeaks, less the synthetic ids the scrub itself wrote. */
export function corpusLeaks(text: string, terms: ScrubTerms): string[] {
  const extra = [...text.matchAll(EXTRA_ID_RE)].map((m) => `id ${m[0]}`);
  return [...new Set([...findLeaks(text, terms), ...extra])].filter((l) => !(l.startsWith("id ") && SYNTH_ID.test(l.slice(3)))).sort();
}

/** Ids and emails in text that has no terms to check against (a committed entry): anything not synthetic. */
export function residualIdsAndEmails(text: string): string[] {
  const found = new Set<string>();
  for (const re of [ID_RE, EXTRA_ID_RE]) for (const m of text.matchAll(re)) if (!SYNTH_ID.test(m[0])) found.add(`id ${m[0]}`);
  for (const m of text.matchAll(EMAIL_RE)) found.add(`email ${m[0]}`);
  return [...found].sort();
}

export interface Draft {
  entry: string;
  /** Scrubbed file contents, by path inside the entry folder. */
  files: Map<string, string>;
  expected: Expected;
  /** Problems that stop the entry being written. */
  refusals: string[];
  /** What was replaced, with the original values: printed at the terminal, never written. */
  replacements: ReturnType<Scrubber["replacements"]>;
  unscrubbed: { question: string; value: string }[];
  report: string;
}

/**
 * Build an entry from a play folder without writing it. `refusals` lists anything that stops it: leaks, a scrub that
 * changed validation's result, a play that isn't a workflow, an entry name that is taken or invalid.
 */
export function draftEntry(dir: string, opts: { entry: string; summary: string; issue?: string; extra?: string[]; keepAnswers?: string[]; root?: string }): Draft {
  const root = opts.root ?? CORPUS_DIR;
  assertEntryName(opts.entry);
  const refusals: string[] = [];
  if (existsSync(join(root, opts.entry))) refusals.push(`fixtures/real-plans/${opts.entry} already exists; pick another name`);
  if (!existsSync(join(dir, "state.json"))) throw new Error(`${dir} is not a play folder (no state.json)`);
  const state = StateJson.parse(JSON.parse(readFileSync(join(dir, "state.json"), "utf8")));
  if ((state.deliverable ?? "workflow") !== "workflow") refusals.push(`${state.client}/${state.id} builds a ${state.deliverable}; the corpus holds workflow plans`);
  if (!existsSync(join(dir, "plan.md"))) refusals.push(`${basename(dir)} has no plan.md: export a play that reached Plan`);

  const terms = folderTerms(dir, { extra: opts.extra, keepAnswers: opts.keepAnswers });
  const rules = rulesFor(terms, { email: "{{email}}", domain: `${CORPUS_CLIENT}.example`, play: opts.entry, client: CORPUS_CLIENT, person: "{{person}}" });
  // The extra ids go right after promote's own id rule, before any literal could rewrite part of one.
  const idRule = rules.findIndex((r) => r.kind === "id");
  rules.splice(idRule + 1, 0, { kind: "id", match: EXTRA_ID_RE, placeholder: () => "", suppliedBy: () => "the client's workspace" });
  const s = new Scrubber(rules, synthId);
  const files = new Map<string, string>();
  for (const [from, to] of sourceFiles(dir)) files.set(to, scrubFile(s, basename(from), readFileSync(join(dir, from), "utf8")));
  for (const [path, text] of files) for (const leak of corpusLeaks(leakText(path, text), terms)) refusals.push(`${path} still has ${leak}`);

  // The scrub must not change what validation sees: the original's errors, scrubbed, must equal the copy's.
  const original = evaluateFolder(dir, `${state.client}/${state.id}`);
  const scrubbedOriginal = { plan: original.plan.map((x) => s.scrub(x, "errors")), gateA: original.gateA.map((x) => s.scrub(x, "errors")) };
  const tmp = mkdtempSync(join(tmpdir(), "gw-real-plan-add-"));
  let copy: Result;
  try {
    for (const [path, text] of files) {
      const target = path.startsWith("play/") ? join(tmp, opts.entry, path.slice("play/".length)) : join(tmp, opts.entry, CONTEXT_SUBDIR, path.slice("context/".length));
      mkdirSync(join(target, ".."), { recursive: true });
      writeFileSync(target, text);
    }
    copy = evaluateFolder(join(tmp, opts.entry), entryPlay(opts.entry));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  if (!sameResult(copy, scrubbedOriginal)) {
    refusals.push(
      ["the scrub changed what validation reports, so the entry wouldn't test the real plan:", ...listDiff("Plan", scrubbedOriginal.plan, copy.plan), ...listDiff("Gate A", scrubbedOriginal.gateA, copy.gateA)].join("\n") +
        "\n  An answer validation reads may have been replaced: keep it with --keep-answer <question id> if it holds nothing client-specific." +
        "\n  If no answer explains it, validation reads a file the entry doesn't copy: add it to PLAY_FILES or CONTEXT_FILES in src/core/real-plans.ts.",
    );
  }
  for (const x of [...copy.plan, ...copy.gateA]) for (const leak of corpusLeaks(x, terms)) refusals.push(`a validation error still has ${leak}`);

  const expected: Expected = {
    summary: opts.summary,
    origin: "real",
    ...(opts.issue ? { issue: opts.issue } : {}),
    captured: verdictOf(copy),
    verdictChanges: [],
    plan: copy.plan,
    gateA: copy.gateA,
  };
  const replacements = s.replacements().filter((r) => !r.sources.every((x) => x === "errors"));
  const unscrubbed = terms.answers.flatMap((a) => a.values.filter((v) => v.length < MIN_LITERAL).map((value) => ({ question: a.question, value })));
  const report = [
    `# Scrub report: \`${opts.entry}\``,
    "",
    "Each client-specific value in the source play was replaced. The original values are not kept here.",
    "",
    "| Kind | Replaced with | Times | Found in |",
    "|---|---|---|---|",
    ...(replacements.length ? replacements.map((r) => `| ${r.kind} | \`${r.placeholder}\` | ${r.count} | ${r.sources.filter((x) => x !== "errors").join(", ")} |`) : ["| (none) | | | |"]),
    "",
    ...(opts.keepAnswers?.length ? [`Answers kept as written (--keep-answer): ${opts.keepAnswers.join(", ")}.`, ""] : []),
    ...(unscrubbed.length ? [`Answers too short to replace safely, checked by hand: ${[...new Set(unscrubbed.map((u) => u.question))].join(", ")}.`, ""] : []),
  ].join("\n");
  return { entry: opts.entry, files, expected, refusals, replacements, unscrubbed, report };
}

/** Write a draft that has no refusals. */
export function saveEntry(d: Draft, root = CORPUS_DIR): string {
  if (d.refusals.length) throw new Error(`Not saved: ${d.refusals.join("; ")}`);
  const dir = join(root, d.entry);
  if (existsSync(dir)) throw new Error(`Not saved: ${dir} already exists`);
  for (const [path, text] of d.files) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  writeExpected(dir, d.expected);
  writeFileSync(join(dir, "scrub-report.md"), d.report);
  return dir;
}
