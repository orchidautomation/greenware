/**
 * `gw blueprint promote`: draft a blueprint from a play that passed Gate B, with the client's specifics scrubbed.
 *
 * The scrub is deterministic code, never an LLM judgment: every rule is a literal or a regular expression, applied
 * in a fixed order, and a residual check runs the same detectors over the result before anything is saved. Each
 * replacement is recorded (kind, placeholder, the original value, how often, which source file) so a person can
 * read what was removed before accepting the draft.
 *
 * Nothing here writes until `saveDraft`, which the CLI calls only with `--accept` at a terminal. The saved draft is
 * `<factory>/blueprints/<id>/blueprint.draft.md`, which the resolver ignores (it reads `blueprint.md` only), so a
 * draft never reaches a play until a person reviews it and renames it. The saved report names what was replaced
 * but never the original values: blueprints are shared across clients and committed to the factory's repo.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { factoryBlueprintsDir, resolveBlueprints } from "./blueprints.ts";
import { clientDir, type Factory, FactoryError, loadClient } from "./factory.ts";
import { writeAtomic } from "./fsutil.ts";
import { currentApproval, loadApproval } from "./gates.ts";
import { loadPlay, playDir, type PlayRef, refString } from "./play.ts";
import { loadQuestions } from "./questions.ts";
import { Breakdown, Contract } from "./schemas.ts";

export const DRAFT_FILE = "blueprint.draft.md";
export const REPORT_FILE = "scrub-report.md";

/** Clay id prefixes, by what the id names. A word starting with one of these and an underscore is treated as an id. */
const ID_KINDS: [prefixes: string[], kind: string][] = [
  [["audseg", "aud", "seg"], "audience id"],
  [["wfrs", "wfn", "wf"], "workflow id"],
  [["fn"], "function id"],
  [["sch"], "schedule id"],
  [["snap", "ver"], "snapshot id"],
  [["ws"], "workspace id"],
  [["t"], "table id"],
  [["f"], "field id"],
];
export const ID_PREFIX_KIND = new Map(ID_KINDS.flatMap(([ps, kind]) => ps.map((p) => [p, kind] as const)));
/** An id: a known prefix, an underscore, then at least one letter or digit, not glued to a preceding word. */
export const ID_RE = new RegExp(`(?<![A-Za-z0-9_])(${[...ID_PREFIX_KIND.keys()].join("|")})_[A-Za-z0-9][A-Za-z0-9_-]*`, "g");
export const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
/** Literal values shorter than this are not replaced (a bare "No" or "45" would rewrite unrelated text); the report lists them. */
export const MIN_LITERAL = 3;

export type ScrubKind = "answer" | "id" | "email" | "client" | "domain" | "play" | "person";

export interface Replacement {
  kind: ScrubKind;
  placeholder: string;
  /** The value that was removed. Shown at the terminal; never written to `blueprints/`. */
  original: string;
  /** Where the placeholder's value comes from when the blueprint is used (an intake question, the Plan stage, …). */
  suppliedBy: string;
  count: number;
  /** The play files it was found in. */
  sources: string[];
}

export interface Draft {
  /** The blueprint id the draft is for. */
  id: string;
  /** The blueprint the draft revises (the one the play used), or null for a new blueprint. */
  revises: string | null;
  /** Where `saveDraft` writes it. */
  path: string;
  reportPath: string;
  markdown: string;
  replacements: Replacement[];
  /** Answer values too short to replace safely: a person checks these by hand. */
  unscrubbed: { question: string; value: string }[];
  /** Anything the residual check still finds in the draft. Saving refuses while this is non-empty. */
  leaks: string[];
  /**
   * The `## ` headings of the factory blueprint being revised that the play's plan doesn't produce, copied into the
   * draft unchanged after the generated sections. Empty for a shipped blueprint or a new one.
   */
  kept: string[];
}

export interface Rule {
  kind: ScrubKind;
  /** A literal (matched case-insensitively, on word edges) or a regex with the g flag. */
  match: string | RegExp;
  placeholder: (value: string) => string;
  suppliedBy: (value: string) => string;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A literal as a case-insensitive regex that doesn't match inside a longer word. */
export function literalRe(value: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9])${escapeRe(value)}(?![A-Za-z0-9])`, "gi");
}

/**
 * What an id becomes. The default is a `{{table id 1}}` placeholder, numbered per kind; the real-plan corpus passes
 * one that keeps the id's shape (`t_synth0001`), so checks that read ids still run on the scrubbed text.
 */
export type IdFormat = (id: { prefix: string; kind: string; n: number }) => string;
const placeholderId: IdFormat = ({ kind, n }) => `{{${kind} ${n}}}`;

/** Runs the rules over each source text in order and keeps a tally of what it replaced. */
export class Scrubber {
  private readonly byKey = new Map<string, Replacement>();
  private readonly idNumbers = new Map<string, string>();
  private readonly counters = new Map<string, number>();
  constructor(
    private readonly rules: Rule[],
    private readonly idFormat: IdFormat = placeholderId,
  ) {}

  scrub(text: string, source: string): string {
    let out = text;
    for (const rule of this.rules) {
      const re = typeof rule.match === "string" ? literalRe(rule.match) : rule.match;
      out = out.replace(re, (value: string) => {
        const placeholder = rule.kind === "id" ? this.idPlaceholder(value) : rule.placeholder(value);
        const key = `${rule.kind}\u0000${value.toLowerCase()}`;
        const r = this.byKey.get(key) ?? { kind: rule.kind, placeholder, original: value, suppliedBy: rule.suppliedBy(value), count: 0, sources: [] };
        r.count += 1;
        if (!r.sources.includes(source)) r.sources.push(source);
        this.byKey.set(key, r);
        return placeholder;
      });
    }
    return out;
  }

  /**
   * Distinct ids get distinct numbers, in the order first seen, so the draft keeps which node uses which. The default
   * format numbers per kind; a custom one (the corpus's) numbers per prefix, so `wf_` and `wfrs_` ids stay apart.
   */
  private idPlaceholder(value: string): string {
    const known = this.idNumbers.get(value);
    if (known) return known;
    const prefix = value.slice(0, value.indexOf("_"));
    const kind = ID_PREFIX_KIND.get(prefix) ?? "id";
    const counter = this.idFormat === placeholderId ? `kind ${kind}` : `prefix ${prefix}`;
    const n = (this.counters.get(counter) ?? 0) + 1;
    this.counters.set(counter, n);
    const p = this.idFormat({ prefix, kind, n });
    this.idNumbers.set(value, p);
    return p;
  }

  replacements(): Replacement[] {
    return [...this.byKey.values()];
  }
}

/** Everything the scrub removes, as literals and patterns. Exported for the residual check and the tests. */
export interface ScrubTerms {
  answers: { question: string; values: string[] }[];
  clientNames: string[];
  domains: string[];
  playId: string;
  people: string[];
}

/** An answer and its comma/semicolon parts, without a trailing "(source)" note, longest first. */
export function answerValues(answer: string): string[] {
  const whole = answer.trim();
  const bare = whole.replace(/\s*\([^()]*\)\s*$/, "").trim();
  const parts = bare.split(/[;,]/).map((s) => s.trim());
  return [...new Set([whole, bare, ...parts])].filter(Boolean).sort((a, b) => b.length - a.length);
}

/** The play files a draft is built from. */
const PLAY_SOURCES = ["breakdown.json", "plan.md", "build.md", "workflow.mmd", "contract.json", "questions.json", "spec.md"];

/** "jane.doe@x.com" → "Jane Doe"; null unless the local part is two or more alphabetic words (not "sales@" or "j@"). */
export function nameFromEmail(email: string): string | null {
  const parts = email.slice(0, email.indexOf("@")).split(/[._-]/);
  if (parts.length < 2 || !parts.every((x) => /^[A-Za-z]{2,}$/.test(x))) return null;
  return parts.map((x) => x[0]!.toUpperCase() + x.slice(1).toLowerCase()).join(" ");
}

export function scrubTerms(f: Factory, ref: PlayRef): ScrubTerms {
  const client = loadClient(f, ref.client);
  const q = loadQuestions(f, ref);
  const answers = (q?.questions ?? [])
    .filter((x) => (x.status === "answered" || x.status === "assumed") && x.answer)
    .map((x) => ({ question: x.id, values: answerValues(x.answer!) }));
  const people = new Set<string>();
  for (const gate of ["A", "B"] as const) {
    const by = loadApproval(f, ref, gate)?.by?.trim();
    if (by) people.add(by);
  }
  // A first.last address names a person: scrub the name wherever it is written out, too. The client's context is
  // read for addresses (never copied into the draft) so a contact it lists is scrubbed in the play's text.
  const dir = playDir(f, ref);
  const texts = [...PLAY_SOURCES.map((x) => readIf(join(dir, x))), loadPlay(f, ref).idea, readIf(join(clientDir(f, ref.client), "CLAUDE.md"))];
  for (const text of texts) for (const m of text.matchAll(EMAIL_RE)) {
    const name = nameFromEmail(m[0]);
    if (name) people.add(name);
  }
  return {
    answers,
    clientNames: [...new Set([client.name, client.id, client.clayWorkspaceName].filter((x): x is string => !!x && x.trim().length >= MIN_LITERAL))],
    domains: client.domain ? [client.domain] : [],
    playId: ref.id,
    people: [...people],
  };
}

/** What each literal kind becomes. `gw blueprint promote` uses these; the real-plan corpus swaps in its own. */
export const PROMOTE_PLACEHOLDERS: Record<"email" | "domain" | "play" | "client" | "person", string> = {
  email: "{{email}}",
  domain: "{{client domain}}",
  play: "{{play}}",
  client: "{{client}}",
  person: "{{person}}",
};

/** The scrub rules for `terms`, in the order they run. */
export function rulesFor(terms: ScrubTerms, placeholders: Record<"email" | "domain" | "play" | "client" | "person", string> = PROMOTE_PLACEHOLDERS): Rule[] {
  const longestFirst = <T extends { value: string }>(xs: T[]) => xs.sort((a, b) => b.value.length - a.value.length);
  const answerRules: Rule[] = longestFirst(
    terms.answers.flatMap((a) => a.values.filter((v) => v.length >= MIN_LITERAL).map((value) => ({ value, question: a.question }))),
  ).map(({ value, question }) => ({ kind: "answer", match: value, placeholder: () => `{{${question}}}`, suppliedBy: () => `intake question ${question}` }));
  const literal = (kind: ScrubKind, values: string[], placeholder: string, suppliedBy: string): Rule[] =>
    longestFirst(values.map((value) => ({ value }))).map(({ value }) => ({ kind, match: value, placeholder: () => placeholder, suppliedBy: () => suppliedBy }));
  return [
    // Emails first, so a domain or a name inside an address goes with the whole address.
    { kind: "email", match: EMAIL_RE, placeholder: () => placeholders.email, suppliedBy: () => "the client's context" },
    { kind: "id", match: ID_RE, placeholder: () => "{{id}}", suppliedBy: (v) => `the client's workspace, chosen at Plan (${ID_PREFIX_KIND.get(v.slice(0, v.indexOf("_"))) ?? "id"})` },
    ...answerRules,
    ...literal("domain", terms.domains, placeholders.domain, "the client's settings"),
    ...literal("play", [terms.playId], placeholders.play, "the new play's id"),
    ...literal("client", terms.clientNames, placeholders.client, "the client's settings"),
    ...literal("person", terms.people, placeholders.person, "the client's context"),
  ];
}

/**
 * What the residual check still finds in `text`: ids, emails, and every scrubbed literal (answers too short to
 * replace are excluded; the draft lists those for a person to check). Empty when the text is clean.
 */
export function findLeaks(text: string, terms: ScrubTerms): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(ID_RE)) found.add(`id ${m[0]}`);
  for (const m of text.matchAll(EMAIL_RE)) found.add(`email ${m[0]}`);
  const literals: [string, string[]][] = [
    ["answer", terms.answers.flatMap((a) => a.values.filter((v) => v.length >= MIN_LITERAL))],
    ["client", terms.clientNames],
    ["domain", terms.domains],
    ["play", [terms.playId]],
    ["person", terms.people],
  ];
  for (const [kind, values] of literals) for (const v of values) if (literalRe(v).test(text)) found.add(`${kind} "${v}"`);
  return [...found].sort();
}

/** The body of a `## Heading` section (up to the next `## `), or "" when absent. */
function section(md: string, heading: string): string {
  const lines = md.split("\n");
  const start = lines.findIndex((l) => l.trim() === heading || l.startsWith(`${heading} `));
  if (start < 0) return "";
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => l.startsWith("## "));
  return (end < 0 ? rest : rest.slice(0, end)).join("\n").trim();
}

/** A `## ` heading's name for matching: without the `## `, a trailing "(…)" note and case. */
function headingKey(heading: string): string {
  return heading.slice(3).replace(/\s*\([^()]*\)\s*$/, "").trim().toLowerCase();
}

/** A markdown file's `## ` sections, each from its heading line up to the next `## ` (or the end), in order. */
function sections(md: string): { heading: string; text: string }[] {
  const out: { heading: string; text: string }[] = [];
  for (const line of md.split("\n")) {
    if (line.startsWith("## ")) out.push({ heading: line.trim(), text: line });
    else if (out.length) out[out.length - 1]!.text += `\n${line}`;
  }
  return out.map((x) => ({ heading: x.heading, text: x.text.trimEnd() }));
}

function readIf(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

/**
 * Why a play can't be promoted, or null when it can: it must be a workflow play whose Gate B approval is current
 * (approved, and the verified artifacts unchanged since).
 */
export function promoteRefusal(f: Factory, ref: PlayRef): string | null {
  const play = loadPlay(f, ref);
  const where = `it is at ${play.stage} (${play.status})`;
  if (play.deliverable !== "workflow") return `${refString(ref)} builds a ${play.deliverable ?? "deliverable not decided yet"}, not a workflow; only workflow plays become blueprints.`;
  const a = loadApproval(f, ref, "B");
  if (!a) return `${refString(ref)} hasn't passed Gate B; ${where}. Promote a play after Gate B is approved.`;
  if (a.decision !== "approved") return `${refString(ref)} was rejected at Gate B; ${where}. Promote a play after Gate B is approved.`;
  if (!currentApproval(f, ref, "B")) return `${refString(ref)}'s Gate B approval no longer covers its verified artifacts (they changed after approval); ${where}.`;
  return null;
}

const ID_FORMAT = /^[a-z0-9][a-z0-9-]*$/;

/**
 * Draft a blueprint from a play that passed Gate B. Reads the play; writes nothing.
 * `as`: the id for a new blueprint. Without it the draft revises the blueprint the play used.
 */
export function draftBlueprint(f: Factory, ref: PlayRef, opts: { as?: string } = {}): Draft {
  const refusal = promoteRefusal(f, ref);
  if (refusal) throw new FactoryError(refusal);
  const play = loadPlay(f, ref);
  if (opts.as !== undefined && !ID_FORMAT.test(opts.as)) throw new FactoryError(`blueprint ids are lowercase letters, digits and dashes; got "${opts.as}"`);
  const id = opts.as ?? play.blueprint;
  if (!id) throw new FactoryError(`${refString(ref)} didn't use a blueprint, so there is nothing to revise; name a new one with --as <id>.`);
  const base = resolveBlueprints(f.root).find((b) => b.id === (opts.as ?? play.blueprint));
  const revises = base ? base.id : null;

  const dir = playDir(f, ref);
  const breakdown = Breakdown.safeParse(JSON.parse(readIf(join(dir, "breakdown.json")) || "null"));
  if (!breakdown.success) throw new FactoryError(`${refString(ref)} has no readable breakdown.json`);
  const b = breakdown.data;
  const contract = Contract.safeParse(JSON.parse(readIf(join(dir, "contract.json")) || "null"));
  const plan = readIf(join(dir, "plan.md"));
  const build = readIf(join(dir, "build.md"));
  const graph = readIf(join(dir, "workflow.mmd")).trim();
  const questions = loadQuestions(f, ref)?.questions ?? [];

  const terms = scrubTerms(f, ref);
  const s = new Scrubber(rulesFor(terms));
  const baseMd = base ? readFileSync(join(base.dir, "blueprint.md"), "utf8") : "";
  const baseLine = (label: string) => baseMd.split("\n").find((l) => l.startsWith(`**${label}:**`))?.slice(label.length + 5).trim() ?? "";
  const fill = (what: string) => `{{fill in: ${what}}}`;
  const orFill = (text: string, what: string) => (text.trim() ? text.trim() : fill(what));

  const title = base ? base.title : s.scrub(b.job, "breakdown.json");
  const lines: string[] = [
    `# Blueprint: ${title} (\`${id}\`)`,
    "",
    `> Draft by \`gw blueprint promote\` from a play that passed Gate B${revises ? `, revising \`${revises}\`` : ""}. Client specifics are replaced with \`{{placeholders}}\`; ${REPORT_FILE} lists them. Review every line, then rename this file to blueprint.md.`,
    "",
    `**Job:** ${s.scrub(b.job, "breakdown.json")}`,
    "",
    `**Matches ideas like:** "${s.scrub(play.idea, "idea.md")}"${baseLine("Matches ideas like") ? `, ${baseLine("Matches ideas like")}` : ""}`,
    "",
    `**Not this blueprint:** ${baseLine("Not this blueprint") || fill("ideas this blueprint should not match, and the blueprint that fits them")}`,
    "",
    "## Trigger and source",
    `- Trigger: ${s.scrub(b.trigger, "breakdown.json")}`,
    ...b.destinations.map((d) => `- Destination: ${s.scrub(d, "breakdown.json")}`),
    `- No-Audiences path: ${fill("the source when the client has no Audiences, or none and why")}`,
    ...(section(plan, "## Audiences") ? ["", s.scrub(section(plan, "## Audiences"), "plan.md")] : []),
    "",
    "## Node graph (reference)",
    orFill(s.scrub(section(plan, "## Primitives"), "plan.md"), "the nodes in order"),
    ...(graph ? ["", "```mermaid", s.scrub(graph, "workflow.mmd"), "```"] : []),
    "",
    "## Intake questions (Clarify asks only what the client context can't answer)",
    ...(questions.length
      ? questions.map((x, i) => `${i + 1}. ${s.scrub(x.question, "questions.json")} (supplies \`{{${x.id}}}\`)`)
      : ["1. " + fill("the questions Clarify asks")]),
    "",
    "## Gates",
    orFill(s.scrub(section(plan, "## Gates"), "plan.md"), "what must happen before what"),
    "",
    "## Cost levers",
    ...(section(plan, "## Cost estimate") ? [`The source play's estimate (rewrite as levers: what to cap, defer or filter first):`, "", s.scrub(section(plan, "## Cost estimate"), "plan.md")] : [fill("how to keep the credits down")]),
    "",
    "## Contract (starting assertions)",
    ...(contract.success && contract.data.assertions.length
      ? contract.data.assertions.map((a) => {
          const threshold = a.threshold ? ` Threshold: ${s.scrub(a.threshold, "contract.json")}.` : "";
          return `- **${a.id} (${a.kind}):** ${s.scrub(a.statement, "contract.json")}.${threshold} Evidence: ${s.scrub(a.evidence, "contract.json")}.`;
        })
      : [`- **A1 (deterministic):** ${fill("the first assertion")}`]),
    "",
    "## Reusable functions",
    orFill(s.scrub(section(plan, "## Function reuse"), "plan.md"), "functions this blueprint reuses, or none"),
    "",
    "## Deviations in the source play",
    orFill([s.scrub(section(plan, "## Blueprint"), "plan.md"), s.scrub(section(build, "## Deviations from plan"), "build.md")].filter((x) => x.trim()).join("\n\n"), "none declared"),
    "",
  ];
  // A factory blueprint holds the team's own edits; a section the play's plan doesn't produce (a house rule, say)
  // goes into the draft as written, so renaming the draft doesn't delete it. A shipped blueprint is left as before.
  const produced = new Set(lines.filter((l) => l.startsWith("## ")).map(headingKey));
  const carried = base?.source === "factory" ? sections(baseMd).filter((x) => !produced.has(headingKey(x.heading))) : [];
  const generated = lines.join("\n").replace(/\n{3,}/g, "\n\n");
  const markdown = carried.length ? `${generated.trimEnd()}\n\n${carried.map((x) => x.text).join("\n\n")}\n` : generated;
  const target = join(factoryBlueprintsDir(f.root), id);
  return {
    id,
    revises,
    path: join(target, DRAFT_FILE),
    reportPath: join(target, REPORT_FILE),
    markdown,
    replacements: s.replacements(),
    unscrubbed: terms.answers.flatMap((a) => a.values.filter((v) => v.length < MIN_LITERAL).map((value) => ({ question: a.question, value }))),
    leaks: findLeaks(markdown, terms),
    kept: carried.map((x) => x.heading),
  };
}

/** The report as saved next to the draft: what was replaced and where it comes from, without the original values. */
export function savedReport(d: Draft): string {
  const rows = d.replacements.map((r) => `| ${r.kind} | \`${r.placeholder}\` | ${r.suppliedBy} | ${r.count} | ${r.sources.join(", ")} |`);
  return [
    `# Scrub report: \`${d.id}\``,
    "",
    "Each client-specific value in the source play was replaced with a placeholder. The original values are not kept here.",
    "",
    "| Kind | Placeholder | Supplied by | Times | Found in |",
    "|---|---|---|---|---|",
    ...(rows.length ? rows : ["| (none) | | | | |"]),
    "",
    ...(d.unscrubbed.length ? [`Answers too short to replace safely (check by hand): ${d.unscrubbed.map((u) => u.question).join(", ")}.`, ""] : []),
    ...(d.kept.length
      ? [`Kept from the current blueprint.md (the play's plan doesn't produce these sections; copied into the draft unchanged, at the end):`, "", ...d.kept.map((h) => `- ${h}`), ""]
      : []),
  ].join("\n");
}

/**
 * Save a draft to `<factory>/blueprints/<id>/`. The CLI calls this only with `--accept` at a terminal.
 * Refuses when the residual check found anything, or when a draft is already waiting there.
 */
export function saveDraft(d: Draft): { draft: string; report: string } {
  if (d.leaks.length) throw new FactoryError(`Not saved: the draft still has client specifics (${d.leaks.join("; ")}). Nothing was written.`);
  if (existsSync(d.path)) throw new FactoryError(`Not saved: a draft is already waiting at ${d.path}. Review it (rename it to blueprint.md) or delete it, then promote again.`);
  mkdirSync(join(d.path, ".."), { recursive: true });
  writeAtomic(d.path, d.markdown);
  writeAtomic(d.reportPath, savedReport(d));
  return { draft: d.path, report: d.reportPath };
}
