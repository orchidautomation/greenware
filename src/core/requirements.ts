import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { clientDir, type Factory, FactoryError } from "./factory.ts";
import { appendJsonl, nowIso, writeAtomic } from "./fsutil.ts";
import { feedbackFrom, personsWords } from "./open-decisions.ts";
import { ICP_STANDARD, notKnown } from "./icp.ts";
import { loadPlay, type PlayRef, playDir, refString } from "./play.ts";
import { loadQuestions } from "./questions.ts";
import { isGateYes } from "./reasons.ts";
import { settledAsKept } from "./kept.ts";
import { type Question, QuestionsFile } from "./schemas.ts";

/**
 * The requirements graph (requirements.json, written by Research): every decision in the breakdown broken
 * into the facts it depends on, each under a canonical key, each resolved from the best available source
 * and given a status. It is how a play surfaces its roadblocks before Plan instead of in Verify, and how
 * answers become precedent for the next play (answers.jsonl).
 */

export const REQUIREMENT_SOURCES = ["standard", "decision", "precedent", "workspace", "research", "client", "none"] as const;

export const Requirement = z.object({
  /** Canonical, dotted lowercase: crm.customer.flag, geo.region.emea, enrollment.sequencer … */
  key: z.string().regex(/^[a-z][a-z0-9_-]*(\.[a-z0-9_-]+)+$/),
  /** The breakdown decision(s) this serves, e.g. ["D1", "D6"]. */
  decisions: z.array(z.string().regex(/^D\d+$/)).min(1),
  /** What has to be true or known, in one sentence. */
  need: z.string().min(1),
  status: z.enum(["verified", "inferred", "guess", "blocked"]),
  /** The answer, when there is one (field id, value, list, rule). */
  answer: z.string().default(""),
  source: z.enum(REQUIREMENT_SOURCES),
  /** The command, file or citation behind it. */
  evidence: z.string().default(""),
  /** For guess and blocked: what you recommend, so a person can answer with "yes". */
  recommendation: z.string().default(""),
  /** The questions.json ids of the person's answers this requirement resolves. Every question the person answered is cited by some requirement. */
  questions: z.array(z.string().regex(/^Q\d+$/)).default([]),
  /** Set when the person's answer contradicts a client standard, a decision or CLAUDE.md: what it contradicts. The requirement is then blocked, so Gate A asks the person to rule. */
  conflict: z.string().default(""),
});
export type Requirement = z.infer<typeof Requirement>;

export const RequirementsFile = z.object({
  decisions: z.array(z.object({ id: z.string().regex(/^D\d+$/), title: z.string().min(1) })).min(1),
  requirements: z.array(Requirement).min(1),
  /** Which requirement carries each thing the person agreed to, or why none does. Read by agreed.ts, which says what is wrong with it. */
  agreed: z.unknown().optional(),
});
export type RequirementsFile = z.infer<typeof RequirementsFile>;

export function loadRequirements(dir: string): RequirementsFile | null {
  const p = join(dir, "requirements.json");
  if (!existsSync(p)) return null;
  try {
    return RequirementsFile.parse(JSON.parse(readFileSync(p, "utf8")));
  } catch {
    return null;
  }
}

export const humanAnswered = (x: Question) => x.status === "answered" && x.answeredBy === "human" && Boolean(x.answer?.trim());

/**
 * A Clarify question the person settled: their own answer, or the default they took when they were asked. `sentBack`: the
 * play has gone back to be planned again on their words at a gate since then. Those words may take the answer back, and
 * nothing here can tell which do.
 */
export interface ClarifyAnswer { id: string; said: string; byDefault: boolean; sentBack: boolean }

/** The stages a new plan comes out of. */
const PLANNING: ReadonlySet<unknown> = new Set(["decompose", "clarify", "research", "spec", "plan"]);

/** What the person settled in Clarify, by question. A default the agent assumed without asking isn't theirs: only taking one while asked leaves an event. */
export function clarifyAnswers(dir: string, questions: readonly Question[] = settledAsKept(dir)): Map<string, ClarifyAnswer> {
  const events = join(dir, "events.jsonl");
  const taken = new Set<string>();
  /** Answered since the person's words at a gate last sent the play back, if they ever did (`replanned`). */
  const since = new Set<string>();
  let [words, replanned] = [false, false];
  for (const line of existsSync(events) ? readFileSync(events, "utf8").split("\n") : []) {
    let e: { type?: string; stage?: string; data?: { id?: string; by?: string; gate?: string; decision?: string; comment?: string; retryFrom?: string } };
    try {
      e = JSON.parse(line);
    } catch {
      continue; // a line cut short by a killed process
    }
    if (words && PLANNING.has(e.stage)) {
      [words, replanned] = [false, true];
      since.clear();
    }
    // The idea read again gets new questions under the same numbers: a default taken before is not this Q3's.
    if ((e.type === "stage.started" && e.stage === "decompose") || (e.type === "note" && ["decompose", "clarify"].includes(e.data?.retryFrom ?? ""))) taken.clear();
    if (e.type === "question.answered" && e.data?.id) {
      since.add(e.data.id);
      if (e.data.by === "default") taken.add(e.data.id);
    } else if (e.type === "gate.reopened") words ||= e.data?.by !== "greenware";
    else if (e.type === "gate.decided") words = e.data?.decision === "rejected" || Boolean(e.data?.comment?.trim() && !isGateYes(e.data.comment, e.data.gate === "B" ? "B" : "A"));
  }
  return new Map(questions.flatMap((x): [string, ClarifyAnswer][] => {
    const byDefault = x.status === "assumed" && x.answeredBy === "default" && taken.has(x.id);
    return x.answer?.trim() && (byDefault || humanAnswered(x)) ? [[x.id, { id: x.id, said: x.answer.trim(), byDefault, sentBack: replanned && !since.has(x.id) }]] : [];
  }));
}

function readQuestions(dir: string): QuestionsFile | null {
  try {
    return QuestionsFile.parse(JSON.parse(readFileSync(join(dir, "questions.json"), "utf8")));
  } catch {
    return null;
  }
}

/** Where a person's answer ranks among the sources: right after standards and decisions, so only these may carry it. */
const CARRIES_PERSON_ANSWER: ReadonlyArray<Requirement["source"]> = ["standard", "decision", "client"];

/** Deterministic checks on a play's requirements.json. */
export function validateRequirements(dir: string): string[] {
  const p = join(dir, "requirements.json");
  if (!existsSync(p)) return ["requirements.json is missing"];
  let file: RequirementsFile;
  try {
    const r = RequirementsFile.safeParse(JSON.parse(readFileSync(p, "utf8")));
    if (!r.success) return r.error.issues.map((i) => `requirements.json: ${i.path.join(".") || "(root)"}: ${i.message}`);
    file = r.data;
  } catch (e) {
    return [`requirements.json is not valid JSON: ${(e as Error).message}`];
  }
  const errors: string[] = [];
  const ids = new Set(file.decisions.map((d) => d.id));
  for (const d of file.decisions) {
    if (!file.requirements.some((r) => r.decisions.includes(d.id))) errors.push(`requirements.json: decision ${d.id} (${d.title}) has no requirement`);
  }
  const seen = new Set<string>();
  for (const r of file.requirements) {
    if (seen.has(r.key)) errors.push(`requirements.json: key ${r.key} appears twice; merge the decisions it serves`);
    seen.add(r.key);
    for (const d of r.decisions) if (!ids.has(d)) errors.push(`requirements.json: ${r.key} serves ${d}, which isn't in decisions`);
    if ((r.status === "verified" || r.status === "inferred") && !r.answer.trim()) errors.push(`requirements.json: ${r.key} is ${r.status} but has no answer`);
    if (r.status === "verified" && !r.evidence.trim()) errors.push(`requirements.json: ${r.key} is verified but cites no evidence`);
    if ((r.status === "guess" || r.status === "blocked") && !r.recommendation.trim()) errors.push(`requirements.json: ${r.key} is ${r.status} without a recommendation`);
  }
  errors.push(...answerErrors(dir, file));
  return errors;
}

/** A conflict can cite an engine-written feedback file, or a ruling/finding/snapshot id recorded in gate feedback. */
function hasRulingCitation(dir: string, citation: string): boolean {
  const feedback = join(dir, "feedback");
  const file = citation.match(/^feedback\/([A-Za-z0-9][A-Za-z0-9._-]*\.md)$/);
  if (file) {
    try {
      readFileSync(join(feedback, file[1]!), "utf8");
      return true;
    } catch {
      return false;
    }
  }
  const id = citation.match(/^(?:ruling|snapshot):([A-Za-z0-9_-]+)$/);
  if (!id || !existsSync(feedback)) return false;
  const target = id[1]!;
  return readdirSync(feedback).some((name) => {
    if (!/^(?:gate-|accepted-).+\.md$/.test(name)) return false;
    try {
      const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`\\b${escaped}\\b`).test(personsWords(name, readFileSync(join(feedback, name), "utf8")));
    } catch {
      return false;
    }
  });
}

/** The person's answers are binding: each is carried by a requirement, outranks the sources below standards and decisions, and a contradiction with a standard is the person's ruling at Gate A. */
function answerErrors(dir: string, file: RequirementsFile): string[] {
  const q = readQuestions(dir);
  if (!q) return [];
  const errors: string[] = [];
  const known = new Set(q.questions.map((x) => x.id));
  const human = new Set(q.questions.filter(humanAnswered).map((x) => x.id));
  const cited = new Set<string>();
  for (const r of file.requirements) {
    for (const id of r.questions) {
      cited.add(id);
      if (!known.has(id)) errors.push(`requirements.json: ${r.key} cites ${id}, which isn't in questions.json`);
    }
    const theirs = r.questions.filter((id) => human.has(id));
    if (r.conflict.trim()) {
      const rulingCitation = r.evidence.trim() && hasRulingCitation(dir, r.evidence.trim());
      if (!theirs.length && !rulingCitation) {
        errors.push(`requirements.json: ${r.key} names a conflict but cites no human answer or existing ruling${r.evidence.trim() ? ` (${r.evidence.trim()} is missing)` : ""}; use "questions" for a Clarify answer or "evidence" for feedback/<file>.md, ruling:<id>, or snapshot:<id>`);
      }
      if (r.status !== "blocked") errors.push(`requirements.json: ${r.key} conflicts with ${r.conflict.trim().slice(0, 80)}; mark it blocked so Gate A asks the person to rule. Neither the answer nor the standard wins silently`);
      continue;
    }
    if (!theirs.length) continue;
    if (!CARRIES_PERSON_ANSWER.includes(r.source)) {
      errors.push(`requirements.json: ${r.key} cites ${theirs.join(", ")}, the person's answer, but resolves from ${r.source}, which ranks below it. Resolve it from the answer (source "client"); if the answer contradicts a standard, a decision or CLAUDE.md, set "conflict" and mark it blocked`);
    }
    if (r.status === "guess") errors.push(`requirements.json: ${r.key} rests on ${theirs.join(", ")}, which the person answered; that is not a guess`);
  }
  for (const id of human) {
    if (!cited.has(id)) errors.push(`requirements.json: the person answered ${id}, but no requirement cites it in "questions". Resolve the requirement it settles from their answer (source "client"), or add a requirement for it`);
  }
  return errors;
}

export function blockedRequirements(dir: string): Requirement[] {
  return loadRequirements(dir)?.requirements.filter((r) => r.status === "blocked") ?? [];
}

/**
 * Why requirements.json can't be read, or null. A file that can't be read hides its blocked requirements, so Gate A
 * treats it as a ruling only the person can make. A missing file counts only when Research left something blocked
 * in it (`blockedWas`).
 */
export function unreadableRequirements(dir: string, blockedWas = false): string | null {
  if (!existsSync(join(dir, "requirements.json"))) return blockedWas ? "requirements.json is missing" : null;
  if (loadRequirements(dir)) return null;
  return validateRequirements(dir)[0] ?? "requirements.json can't be read";
}

/**
 * Keys that were blocked when Research finished and aren't now, and that no ruling of the person names: the
 * planner can't rule on a blocked requirement. A ruling is a Gate A comment (`comment`, the one being given) or a
 * feedback/ file with the person's words; what Clay or a checking stage said is none.
 */
export function keysLeftBlockedWithoutRuling(f: Factory, ref: PlayRef, comment = ""): string[] {
  const was = loadPlay(f, ref).blockedAtResearch ?? [];
  if (!was.length) return [];
  const dir = playDir(f, ref);
  const file = loadRequirements(dir);
  if (!file) return was;
  const blocked = new Set(file.requirements.filter((r) => r.status === "blocked").map((r) => r.key));
  const feedback = join(dir, "feedback");
  const said = [comment, ...(existsSync(feedback) ? readdirSync(feedback).filter((n) => feedbackFrom(n) === "person").map((n) => personsWords(n, readFileSync(join(feedback, n), "utf8"))) : [])].join("\n");
  return was.filter((k) => !blocked.has(k) && !said.includes(k));
}

const MARK: Record<Requirement["status"], string> = { verified: "✓", inferred: "~", guess: "?", blocked: "✗" };

/** Mermaid view of the graph: decisions → requirements, colored by status. Engine-rendered, never by an agent. */
export function renderRequirementsMermaid(file: RequirementsFile): string {
  const esc = (s: string) => s.replace(/"/g, "'").replace(/[<>]/g, "");
  const lines = ["flowchart LR"];
  for (const d of file.decisions) lines.push(`  ${d.id}["${esc(`${d.id} ${d.title}`)}"]`);
  file.requirements.forEach((r, i) => {
    lines.push(`  R${i}["${MARK[r.status]} ${esc(r.key)}${r.answer ? `<br/>${esc(r.answer.slice(0, 60))}` : ""}"]:::${r.status}`);
    for (const d of r.decisions) lines.push(`  ${d} --> R${i}`);
  });
  lines.push(
    "  classDef verified stroke:#2e7d32,stroke-width:2px",
    "  classDef inferred stroke:#9e9d24,stroke-width:2px",
    "  classDef guess stroke:#ef6c00,stroke-width:2px",
    "  classDef blocked stroke:#c62828,stroke-width:3px",
  );
  return `${lines.join("\n")}\n`;
}

export function requirementsSummary(file: RequirementsFile): string {
  const n = (s: Requirement["status"]) => file.requirements.filter((r) => r.status === s).length;
  return `${n("verified")} verified · ${n("inferred")} inferred · ${n("guess")} guesses · ${n("blocked")} blocked`;
}

/** Certainty order for the stage digest: what can stop the work first, then the assumptions, then what holds. */
const DIGEST_ORDER: Requirement["status"][] = ["blocked", "guess", "inferred", "verified"];

/** About 40 lines of answers: enough for the stages to honour every requirement without pasting the file. */
export const REQUIREMENTS_DIGEST_MAX = 1200;

/**
 * A bounded digest of Research's requirements for the stages that must honour them (ORCHID-428): one line per
 * requirement as `key · status · answer`, blocked first, then guesses, inferences and verified facts. The answer
 * is the requirement's own answer (or, when it has none, the recommendation or the need). Past `max` characters
 * the rest is a count: the stages know what they did not see.
 */
export function requirementsDigest(file: RequirementsFile | null, max = REQUIREMENTS_DIGEST_MAX): string {
  if (!file) return "(requirements.json is missing: no structured requirements reached this stage)";
  const rank = (r: Requirement) => DIGEST_ORDER.indexOf(r.status);
  const rows = [...file.requirements].sort((a, b) => rank(a) - rank(b) || a.key.localeCompare(b.key));
  const lines: string[] = [];
  let used = 0;
  for (const r of rows) {
    const answer = (r.answer.trim() || r.recommendation.trim() || r.need.trim()).replace(/\s+/g, " ");
    const detail = answer.length > 140 ? `${answer.slice(0, 137)}…` : answer;
    const line = `- ${r.key} · ${r.status} · ${detail}`;
    if (used + line.length + 1 > max) break;
    lines.push(line);
    used += line.length + 1;
  }
  const hidden = rows.length - lines.length;
  if (hidden > 0) lines.push(`- (${hidden} more in requirements.json; read it for the rest)`);
  return lines.join("\n");
}

/** Write requirements.mmd next to requirements.json (after Research validates). */
export function renderRequirementsFiles(dir: string): void {
  const file = loadRequirements(dir);
  if (file) writeAtomic(join(dir, "requirements.mmd"), renderRequirementsMermaid(file));
}

// ── Precedent ───────────────────────────────────────────────────────────────────────────────────────

export interface Answer {
  key: string;
  answer: string;
  source: string;
  evidence: string;
  play: string;
  at: string;
}

function answersPath(f: Factory, clientId: string): string {
  return join(clientDir(f, clientId), "answers.jsonl");
}

const AnswerLine = z.object({ key: z.string().min(1), answer: z.string(), source: z.string(), evidence: z.string(), play: z.string(), at: z.string() });

/** Answers in force for each key (the latest), and the lines of answers.jsonl that couldn't be read (named by line). */
export function readAnswers(f: Factory, clientId: string): { answers: Answer[]; skipped: string[] } {
  const p = answersPath(f, clientId);
  if (!existsSync(p)) return { answers: [], skipped: [] };
  const latest = new Map<string, Answer>();
  const skipped: string[] = [];
  for (const [i, l] of readFileSync(p, "utf8").split("\n").entries()) {
    if (!l.trim()) continue;
    try {
      const a = AnswerLine.parse(JSON.parse(l));
      latest.set(a.key, a);
    } catch {
      skipped.push(`${p}:${i + 1}`);
    }
  }
  return { answers: [...latest.values()].sort((a, b) => a.key.localeCompare(b.key)), skipped };
}

export function currentAnswers(f: Factory, clientId: string): Answer[] {
  return readAnswers(f, clientId).answers;
}

/**
 * Requirement keys that state a fact about the client itself: who counts as a customer, who is off-limits, the
 * ICP and persona defaults, what a region means, which field to trust, consent and connection facts. A play
 * that verified one of these has learned something every later play of the client can reuse. Every other key
 * (seeds.*, audience.source.*, holdout.*, routing.*, schedule.cadence, budget.*, send.*, outreach.*, a
 * persona.<play>, a new key Research invented) is a choice this play made, so it stays with the play.
 */
const CLIENT_LEVEL_KEYS = [
  /^crm\.customer\./, /^crm\.opp\.type$/, /^crm\.renewal\.date$/, /^account\.tier$/,
  /^reach\.company\.exclude$/, /^reach\.person\.exclude$/,
  /^icp\.company\.default$/, /^persona\.default$/, /^geo\.region\./, /^geo\.field_precedence$/, /^identity\.person_linkedin$/,
  /^consent\./, /^alerts\.slack\.connection$/,
];

export function isClientLevelKey(key: string): boolean {
  return CLIENT_LEVEL_KEYS.some((re) => re.test(key));
}

/** An entry that is not a client default: a verified requirement outside the client-level families, recorded before Gate B limited precedent to them. Standing answers are always the person's call. */
export function isPlayScopedEntry(a: Pick<Answer, "key" | "source">): boolean {
  return a.source !== "standing" && !isClientLevelKey(a.key);
}

/** The key a standing answer is recorded under: stable across plays, so a later play's answer to the same question replaces it. */
export function standingKey(question: string): string {
  return `standing.${question.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "")}`;
}

/**
 * When a person approves Gate B, what this play established becomes precedent for the client's later plays,
 * appended to clients/<id>/answers.jsonl and rendered to answers.md for every later stage of every play:
 * - requirements Verify and Gate B stood behind (`verified`, whoever answered them) whose key is a client-level
 *   fact (isClientLevelKey); a verified key that only describes this play (a seed audience, a cut, a holdout)
 *   stays with the play, as do guesses, inferences and anything the play only assumed;
 * - answers the person marked standing (`gw answer … --standing`), in their own words.
 * While a person's "not known yet" is the client's customer profile, whom one play targets stays with that play.
 * An unchanged entry isn't appended again. `gw client precedent` lists and forgets entries.
 */
export function recordPrecedent(f: Factory, ref: PlayRef): { recorded: number; skipped: string[] } {
  const play = loadPlay(f, ref);
  const file = loadRequirements(playDir(f, ref));
  const open = notKnown(f, play.client) !== null;
  const entries: Array<Omit<Answer, "play" | "at">> = (file?.requirements ?? [])
    .filter((r) => r.status === "verified" && r.answer.trim() && isClientLevelKey(r.key) && !(open && r.key === ICP_STANDARD))
    .map((r) => ({ key: r.key, answer: r.answer, source: r.source, evidence: r.evidence }));
  for (const x of loadQuestions(f, ref)?.questions ?? []) {
    if (x.standing && x.status === "answered" && x.answeredBy === "human" && x.answer?.trim()) {
      entries.push({ key: standingKey(x.question), answer: x.answer, source: "standing", evidence: `${refString(play)} ${x.id}: ${x.question}` });
    }
  }
  const inForce = new Map(readAnswers(f, play.client).answers.map((a) => [a.key, a]));
  let recorded = 0;
  for (const e of entries) {
    const cur = inForce.get(e.key);
    if (cur && cur.answer === e.answer) continue;
    appendJsonl(answersPath(f, play.client), { ...e, play: refString(play), at: nowIso() } satisfies Answer);
    recorded++;
  }
  return { recorded, skipped: renderAnswers(f, play.client) };
}

/** Remove every line of answers.jsonl for `key` (lines nobody can read stay where they are) and re-render answers.md. Returns how many were removed. */
export function forgetPrecedent(f: Factory, clientId: string, key: string): number {
  const p = answersPath(f, clientId);
  const lines = existsSync(p) ? readFileSync(p, "utf8").split("\n") : [];
  const keep = lines.filter((l) => {
    try {
      return !l.trim() || AnswerLine.parse(JSON.parse(l)).key !== key;
    } catch {
      return true;
    }
  });
  const removed = lines.filter((l) => l.trim()).length - keep.filter((l) => l.trim()).length;
  if (!removed) {
    const known = readAnswers(f, clientId).answers.map((a) => a.key);
    throw new FactoryError(`${clientId} has no precedent ${key}${known.length ? `; its entries: ${known.join(", ")}` : "; it has none"}`);
  }
  writeAtomic(p, keep.filter((l) => l.trim()).map((l) => `${l}\n`).join(""));
  renderAnswers(f, clientId);
  return removed;
}

/** Rewrite answers.md from answers.jsonl; returns the unreadable lines it skipped. */
export function renderAnswers(f: Factory, clientId: string): string[] {
  const { answers, skipped } = readAnswers(f, clientId);
  writeAtomic(join(clientDir(f, clientId), "answers.md"), answersMarkdown(answers, skipped));
  return skipped;
}
export function answersMarkdown(all: readonly Answer[], skipped: readonly string[]): string {
  const body = all.length ? all.map((a) => `- \`${a.key}\`: ${a.answer} (${a.source}${a.evidence ? `; ${a.evidence}` : ""}; ${a.play}, ${a.at.slice(0, 10)})${isPlayScopedEntry(a) ? " [play-scoped: recorded for one play, not a client default; reuse it only if it still applies to this play]" : ""}`).join("\n") : "- none yet";
  return `# Precedent: answered requirements\n\nWhat earlier plays established for this client, by key: requirements their Verify stood behind, and answers a person marked standing. Reuse them, citing the play; re-check a field still exists before relying on it. Generated from answers.jsonl; don't edit.\n\n${body}\n${skipped.length ? `\n> Skipped unreadable lines (fix or delete them): ${skipped.join(", ")}\n` : ""}`;
}
