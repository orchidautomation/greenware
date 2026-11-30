import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { clientDir, type Factory } from "./factory.ts";
import { appendJsonl, nowIso, writeAtomic } from "./fsutil.ts";
import { loadPlay, type PlayRef, playDir, refString } from "./play.ts";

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
});
export type Requirement = z.infer<typeof Requirement>;

export const RequirementsFile = z.object({
  decisions: z.array(z.object({ id: z.string().regex(/^D\d+$/), title: z.string().min(1) })).min(1),
  requirements: z.array(Requirement).min(1),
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
  return errors;
}

export function blockedRequirements(dir: string): Requirement[] {
  return loadRequirements(dir)?.requirements.filter((r) => r.status === "blocked") ?? [];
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
 * When a person approves Gate A, the play's verified and client-answered requirements become precedent:
 * appended to clients/<id>/answers.jsonl and rendered to answers.md for every later stage of every play.
 */
export function recordPrecedent(f: Factory, ref: PlayRef): { recorded: number; skipped: string[] } {
  const file = loadRequirements(playDir(f, ref));
  if (!file) return { recorded: 0, skipped: [] };
  const play = loadPlay(f, ref);
  const keep = file.requirements.filter((r) => r.answer.trim() && (r.status === "verified" || r.source === "client"));
  for (const r of keep) {
    appendJsonl(answersPath(f, play.client), { key: r.key, answer: r.answer, source: r.source, evidence: r.evidence, play: refString(play), at: nowIso() } satisfies Answer);
  }
  return { recorded: keep.length, skipped: renderAnswers(f, play.client) };
}

/** Rewrite answers.md from answers.jsonl; returns the unreadable lines it skipped. */
export function renderAnswers(f: Factory, clientId: string): string[] {
  const { answers: all, skipped } = readAnswers(f, clientId);
  const body = all.length ? all.map((a) => `- \`${a.key}\`: ${a.answer} (${a.source}${a.evidence ? `; ${a.evidence}` : ""}; ${a.play}, ${a.at.slice(0, 10)})`).join("\n") : "- none yet";
  writeAtomic(
    join(clientDir(f, clientId), "answers.md"),
    `# Precedent: answered requirements\n\nRequirements earlier plays resolved (verified, or answered by the client), by key. Reuse them, citing the play; re-check a field still exists before relying on it. Generated from answers.jsonl; don't edit.\n\n${body}\n${skipped.length ? `\n> Skipped unreadable lines (fix or delete them): ${skipped.join(", ")}\n` : ""}`,
  );
  return skipped;
}
