import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { creditEstimate, creditLines, creditsShort } from "./credits.ts";
import type { Factory } from "./factory.ts";
import { gateArtifacts, gateBCoverage } from "./gates.ts";
import { type PlayRef, playDir } from "./play.ts";
import { AuditRecord, Contract, type PlayState, Verification } from "./schemas.ts";
import { readinessWarning } from "./readiness.ts";
import { loadPrereqs } from "./setup.ts";
import { snapshotOf } from "./snapshot.ts";

/**
 * What a person is approving at a gate, built from the engine's own records (the signed snapshot, the
 * validated verification.json, contract.json and audit.json, prereqs.json) and never from agent prose.
 * Every surface (gw show, the Herdr popup and viewer, the board) renders these lines; none re-derives them.
 */

export interface ReviewLine {
  text: string;
  tone?: "heading" | "dim" | "good" | "bad" | "warn";
}

const MAX_EVIDENCE = 160;

function cut(text: string, max = MAX_EVIDENCE): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function readOptional<T>(dir: string, file: string, parse: (raw: unknown) => T): { value: T | null; problem: string | null } {
  const p = join(dir, file);
  if (!existsSync(p)) return { value: null, problem: `${file} is missing` };
  try {
    return { value: parse(JSON.parse(readFileSync(p, "utf8"))), problem: null };
  } catch (e) {
    return { value: null, problem: `${file} is unreadable: ${cut((e as Error).message, 120)}` };
  }
}

/** The files the person should read before deciding, in the play folder, exactly those the gate's approval is bound to plus the rulings. */
export function gateReviewFiles(f: Factory, play: PlayState, gate: "A" | "B"): string[] {
  const dir = playDir(f, play);
  const bound = gateArtifacts(play.deliverable, gate).map((x) => x.replace(/\?$/, ""));
  const extra = play.deliverable !== "workflow" ? [] : gate === "A" ? ["requirements.json", "needs-ruling.md"] : ["audit.json", "workflow.built.mmd"];
  return [...new Set([...bound, ...extra])].filter((x) => existsSync(join(dir, x)));
}

/** Gate A: what approving creates in the client's Clay workspace, from prereqs.json. */
function gateACreates(f: Factory, play: PlayState): ReviewLine[] {
  if (play.deliverable !== "workflow") return [];
  let prereqs: ReturnType<typeof loadPrereqs>;
  try {
    prereqs = loadPrereqs(playDir(f, play));
  } catch (e) {
    return [{ text: `prereqs.json is unreadable: ${cut((e as Error).message, 160)}`, tone: "bad" }];
  }
  if (!prereqs) return [{ text: "prereqs.json is missing: Gate A cannot create anything until Plan writes it", tone: "bad" }];
  const names = (xs: { name: string }[]) => xs.map((x) => x.name).join(", ");
  const lines: ReviewLine[] = [{ text: "Approving Gate A creates, in the client's Clay workspace (prereqs.json):", tone: "heading" }];
  lines.push({ text: `  ${prereqs.fields.length} field${prereqs.fields.length === 1 ? "" : "s"}${prereqs.fields.length ? `: ${names(prereqs.fields)}` : ""}` });
  lines.push({ text: `  ${prereqs.audiences.length} saved audience${prereqs.audiences.length === 1 ? "" : "s"}${prereqs.audiences.length ? `: ${prereqs.audiences.map((a) => `${a.name}${a.role ? ` (${a.role})` : ""}`).join(", ")}` : ""}` });
  if (prereqs.records.length) lines.push({ text: `  reads ${prereqs.records.length} named record${prereqs.records.length === 1 ? "" : "s"}: ${prereqs.records.map((r) => `${r.key}=${r.recordId}`).join(", ")}` });
  if (prereqs.existingTables.length) {
    lines.push({ text: "  uses existing tables; each use needs the person's own OK, named exactly in --allow-table:", tone: "warn" });
    for (const use of prereqs.existingTables) lines.push({ text: `    ${use}: ${use.startsWith("source:") ? "reads rows from it" : "a CSV the person imports by hand"}`, tone: "warn" });
  }
  if (prereqs.fieldBudgetRequest) lines.push({ text: `  asks for a field-budget exception: ${cut(prereqs.fieldBudgetRequest)}`, tone: "warn" });
  for (const x of prereqs.external) lines.push({ text: `  for a person, needed by ${x.neededBy}: ${x.key}: ${cut(x.what)}`, tone: "dim" });
  return lines;
}

export function gateReviewLines(f: Factory, play: PlayState, gate: "A" | "B"): ReviewLine[] {
  const cost = creditLines(f, play, gate).map((text): ReviewLine => ({ text, tone: /^fan-out:/.test(text) ? "warn" : undefined }));
  if (gate === "A") {
    const notOnboarded = readinessWarning(f, play.client);
    return [...cost, ...gateACreates(f, play), ...(notOnboarded ? [{ text: notOnboarded, tone: "warn" as const }] : [])];
  }
  const report = gateBReport(f, play);
  return [...cost, ...gateBLines(report)];
}

/** One line saying what approving the gate commits to: for a confirm step, where a person decides on a single keystroke's worth of context. */
export function gateSummary(f: Factory, play: PlayState, gate: "A" | "B"): string {
  const parts: string[] = [];
  const e = creditEstimate(f, play);
  if (e) parts.push(creditsShort(e));
  if (gate === "A") {
    try {
      const p = play.deliverable === "workflow" ? loadPrereqs(playDir(f, play)) : null;
      if (p) parts.push(`creates ${p.fields.length} field${p.fields.length === 1 ? "" : "s"} and ${p.audiences.length} audience${p.audiences.length === 1 ? "" : "s"}${p.existingTables.length ? `, uses ${p.existingTables.join(" and ")}` : ""}`);
    } catch {
      parts.push("prereqs.json is unreadable");
    }
    return parts.join(" · ");
  }
  const r = gateBReport(f, play);
  if (r.publishesSnapshotId) parts.push(`publishes snapshot ${r.publishesSnapshotId}`);
  if (r.assertions.length) parts.push(`${r.counts.passed} passed, ${r.counts.failed} failed, ${r.counts.unverified} unverified`);
  const open = r.assertions.filter((a) => a.status !== "passed").map((a) => a.id);
  if (open.length) parts.push(`not passed: ${open.join(", ")}`);
  if (r.audit) parts.push(`audit: ${r.audit.verdict === "pass" ? "pass" : "changes requested"}`);
  if (r.mismatches.length || r.problems.length) parts.push(`${r.mismatches.length + r.problems.length} record problem${r.mismatches.length + r.problems.length === 1 ? "" : "s"} (see the Review tab)`);
  return parts.join(" · ");
}

export interface GateBAssertion {
  id: string;
  statement: string | null;
  kind: string | null;
  status: "passed" | "failed" | "unverified";
  evidence: string;
  rowIds: string[];
  fix?: string;
  needsHuman: boolean;
}

export interface GateBReport {
  /** The snapshot verification.json says it tested, and the one snapshot.json says Gate B publishes. */
  verifiedSnapshotId: string | null;
  publishesSnapshotId: string | null;
  assertions: GateBAssertion[];
  counts: { passed: number; failed: number; unverified: number };
  realRecordsTested: number | null;
  /** audit.json, numbered as `gw accept --fix` names them (F1 first). */
  audit: { verdict: "pass" | "changes_requested"; findings: { id: string; area: string; severity: string; finding: string; fix?: string }[] } | null;
  accepted: string[];
  fixed: string[];
  coverage: { requiresAcceptance: boolean; unverifiedIds: string[]; total: number } | null;
  /** Where the agent's prose (verification.md, audit.md) or contract.json disagrees with the engine's records. */
  mismatches: string[];
  /** Records that are missing or unreadable. */
  problems: string[];
}

const STATUS_WORDS = /\b(passed|failed|unverified)\b/gi;

/** verification.md, audit.md and contract.json against the validated JSON: any line the person might read that says something else. */
function findMismatches(dir: string, verification: Verification, audit: AuditRecord | null, contract: Contract | null, publishes: string | null): string[] {
  const out: string[] = [];
  const md = existsSync(join(dir, "verification.md")) ? readFileSync(join(dir, "verification.md"), "utf8") : "";
  for (const v of verification.verdicts) {
    for (const line of md.split("\n").filter((l) => new RegExp(`\\b${v.id}\\b`).test(l))) {
      const said = (line.match(STATUS_WORDS) ?? []).map((w) => w.toLowerCase());
      if (said.length && !said.includes(v.status)) out.push(`verification.md says ${v.id} ${said[0]}, but verification.json (the engine's record) says ${v.status}`);
    }
    const recorded = contract?.assertions.find((a) => a.id === v.id)?.status;
    if (recorded && recorded !== "pending" && recorded !== "claimed" && recorded !== v.status) out.push(`contract.json has ${v.id} as ${recorded}, but verification.json says ${v.status}`);
  }
  if (audit && existsSync(join(dir, "audit.md"))) {
    const verdict = /^## Verdict[ \t]*$([\s\S]*?)(?=^## |$(?![\s\S]))/m.exec(readFileSync(join(dir, "audit.md"), "utf8"))?.[1] ?? "";
    const changes = /changes[_ ]requested/i.test(verdict);
    const pass = /\bpass(?:ed)?\b/i.test(verdict);
    if (audit.verdict === "changes_requested" && pass && !changes) out.push("audit.md's verdict reads as a pass, but audit.json (the engine's record) says changes_requested");
    if (audit.verdict === "pass" && changes) out.push("audit.md's verdict asks for changes, but audit.json (the engine's record) says pass");
  }
  if (publishes && verification.snapshotId !== publishes) out.push(`Verify tested snapshot ${verification.snapshotId}, but approving publishes snapshot ${publishes}`);
  return out;
}

export function gateBReport(f: Factory, ref: PlayState | PlayRef): GateBReport {
  const dir = playDir(f, ref);
  const problems: string[] = [];
  const verification = readOptional(dir, "verification.json", (raw) => Verification.parse(raw));
  const contract = readOptional(dir, "contract.json", (raw) => Contract.parse(raw));
  const audit = readOptional(dir, "audit.json", (raw) => AuditRecord.parse(raw));
  if (verification.problem) problems.push(verification.problem);
  if (contract.problem) problems.push(contract.problem);
  if (audit.problem && "deliverable" in ref && ref.deliverable === "workflow") problems.push(audit.problem);
  const publishes = snapshotOf(f, ref)?.snapshotId ?? null;
  const play = "deliverable" in ref ? ref : null;
  const assertions: GateBAssertion[] = (verification.value?.verdicts ?? []).map((v) => {
    const a = contract.value?.assertions.find((x) => x.id === v.id);
    return { id: v.id, statement: a?.statement ?? null, kind: a?.kind ?? null, status: v.status, evidence: v.evidence, rowIds: v.rowIds, ...(v.fix ? { fix: v.fix } : {}), needsHuman: v.needsHuman === true };
  });
  let coverage: GateBReport["coverage"] = null;
  if (verification.value && play?.deliverable === "workflow") {
    try {
      const c = gateBCoverage(f, ref);
      coverage = { requiresAcceptance: c.requiresAcceptance, unverifiedIds: c.unverifiedIds, total: c.total };
    } catch {
      coverage = null;
    }
  }
  const auditValue = audit.value;
  if (auditValue?.verdict === "pass" && auditValue.findings.some((x) => x.severity === "blocker")) problems.push("audit.json says pass but lists a blocker: do not treat the audit as clean");
  return {
    verifiedSnapshotId: verification.value?.snapshotId ?? null,
    publishesSnapshotId: publishes,
    assertions,
    counts: { passed: assertions.filter((x) => x.status === "passed").length, failed: assertions.filter((x) => x.status === "failed").length, unverified: assertions.filter((x) => x.status === "unverified").length },
    realRecordsTested: verification.value?.realRecordsTested ?? null,
    audit: auditValue ? { verdict: auditValue.verdict, findings: auditValue.findings.map((x, i) => ({ id: `F${i + 1}`, area: x.area, severity: x.severity, finding: x.finding, ...(x.fix ? { fix: x.fix } : {}) })) } : null,
    accepted: play?.accepted ?? [],
    fixed: play?.fixed ?? [],
    coverage,
    mismatches: verification.value ? findMismatches(dir, verification.value, auditValue, contract.value, publishes) : [],
    problems,
  };
}

const MARK = { passed: "✓", failed: "✗", unverified: "?" } as const;
const TONE = { passed: "good", failed: "bad", unverified: "warn" } as const;

export function gateBLines(r: GateBReport): ReviewLine[] {
  const lines: ReviewLine[] = [];
  if (r.publishesSnapshotId) lines.push({ text: `Approving publishes snapshot ${r.publishesSnapshotId} (draft sequences are never launched)` });
  for (const m of r.mismatches) lines.push({ text: `! ${m}`, tone: "bad" });
  for (const p of r.problems) lines.push({ text: `! ${p}`, tone: "bad" });
  if (r.assertions.length) {
    lines.push({ text: `Verification (verification.json): ${r.counts.passed} passed · ${r.counts.failed} failed · ${r.counts.unverified} unverified${r.realRecordsTested !== null ? ` · ${r.realRecordsTested} real record${r.realRecordsTested === 1 ? "" : "s"} tested` : ""}`, tone: "heading" });
    if (r.coverage?.requiresAcceptance) lines.push({ text: `  ${r.coverage.unverifiedIds.length}/${r.coverage.total} assertions are unverified (${r.coverage.unverifiedIds.join(", ")}): publishing needs --accept-unverified "<reason>"`, tone: "warn" });
    for (const a of r.assertions) {
      const disposition = [...r.accepted, ...r.fixed].some((x) => x.startsWith(`${a.id}:`) || x.startsWith(`${a.id} `)) ? " (ruled on by a person)" : "";
      lines.push({ text: `  ${MARK[a.status]} ${a.id}${a.kind ? ` [${a.kind}]` : ""}${a.statement ? ` ${cut(a.statement, 100)}` : ""}: ${a.status.toUpperCase()}${disposition}`, tone: TONE[a.status] });
      lines.push({ text: `      ${cut(a.evidence)}${a.rowIds.length ? ` [rows: ${a.rowIds.join(", ")}]` : ""}`, tone: "dim" });
      if (a.status === "failed" && a.fix) lines.push({ text: `      fix: ${cut(a.fix)}`, tone: "dim" });
    }
  }
  if (r.audit) {
    lines.push({ text: `Audit (audit.json): ${r.audit.verdict === "pass" ? "pass" : "changes requested"}${r.audit.findings.length ? `, ${r.audit.findings.length} finding${r.audit.findings.length === 1 ? "" : "s"}` : ""}`, tone: "heading" });
    for (const x of r.audit.findings) lines.push({ text: `  ${x.severity === "blocker" ? "✗" : x.severity === "needs_human" ? "?" : "·"} ${x.id} ${x.severity} [${x.area}] ${cut(x.finding)}${x.fix ? ` → ${cut(x.fix, 100)}` : ""}`, tone: x.severity === "blocker" ? "bad" : x.severity === "needs_human" ? "warn" : "dim" });
  }
  for (const x of r.accepted) lines.push({ text: `accepted by a person: ${x}`, tone: "warn" });
  for (const x of r.fixed) lines.push({ text: `fixed on a person's ruling: ${x}`, tone: "good" });
  return lines;
}
