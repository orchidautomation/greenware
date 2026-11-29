import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { nowIso, sha256, writeAtomic, writeJson } from "./fsutil.ts";
import { type Factory, FactoryError } from "./factory.ts";
import { appendEvent, loadPlay, type PlayRef, playDir, savePlay, setStatus } from "./play.ts";
import { nextStage, stageDef } from "./pipeline.ts";
import { signRecord, verifyRecord } from "./integrity.ts";
import { Approval, Contract } from "./schemas.ts";
import { blockedRequirements, recordPrecedent, type Requirement } from "./requirements.ts";
import { applySetup, FieldBudgetError, loadPrereqs } from "./setup.ts";

/** Artifacts a gate approval is bound to. Changing any of them after approval voids it. */
export const GATE_ARTIFACTS: Record<"A" | "B", string[]> = {
  A: ["spec.md", "contract.json", "plan.md", "workflow.mmd", "prereqs.json?", "golive.md?"],
  B: ["verification.md", "audit.md", "snapshot.json"],
};

export function gateHash(f: Factory, ref: PlayRef, gate: "A" | "B"): string {
  const dir = playDir(f, ref);
  const parts = GATE_ARTIFACTS[gate].flatMap((entry) => {
    // A trailing "?" marks an optional artifact: hashed when present, so adding it later voids the approval.
    const optional = entry.endsWith("?");
    const file = optional ? entry.slice(0, -1) : entry;
    const p = join(dir, file);
    if (!existsSync(p)) {
      if (optional) return [];
      throw new FactoryError(`Cannot hash gate ${gate}: ${file} is missing`);
    }
    const text = readFileSync(p, "utf8");
    // The contract's definitions are what Gate A approves; verdicts written later by the engine are not.
    if (file === "contract.json") return [`${file}\n${contractDefinitions(text)}`];
    return [`${file}\n${text}`];
  });
  return sha256(parts);
}

/** The approved meaning of a contract: assertion definitions without verdict fields. */
function contractDefinitions(text: string): string {
  try {
    const c = Contract.parse(JSON.parse(text));
    return JSON.stringify(c.assertions.map(({ id, statement, kind, evidence, tool, threshold }) => ({ id, statement, kind, evidence, tool, threshold })));
  } catch {
    return text;
  }
}

export function approvalPath(f: Factory, ref: PlayRef, gate: "A" | "B"): string {
  return join(playDir(f, ref), "approvals", `${gate}.json`);
}

export function loadApproval(f: Factory, ref: PlayRef, gate: "A" | "B"): Approval | null {
  const p = approvalPath(f, ref, gate);
  if (!existsSync(p)) return null;
  const raw = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
  // Approvals sit in the agent's working folder: only engine-signed ones count.
  return verifyRecord(f.root, raw) ? Approval.parse(raw) : null;
}

/** True only when the gate was approved AND the reviewed artifacts are unchanged since. */
export function isGateApproved(f: Factory, ref: PlayRef, gate: "A" | "B"): boolean {
  const a = loadApproval(f, ref, gate);
  if (!a || a.decision !== "approved") return false;
  try {
    return a.artifactHash === gateHash(f, ref, gate);
  } catch {
    return false;
  }
}

export interface GateDecision {
  gate: "A" | "B";
  decision: "approved" | "rejected";
  by?: string;
  comment?: string;
  /**
   * Gate A rejections only: the person's comment is their ruling, and it approves the replan on their behalf
   * unless the planner raises something new (needs-ruling.md). Same mechanism as `gw reopen --approve`.
   */
  approveReplan?: boolean;
  waiveFieldBudget?: string;
}

/** Decisions only the person can make before Gate A passes: the planner's open questions and blocked requirements. */
export interface PendingRulings {
  /** needs-ruling.md, when the planner wrote one. */
  needsRuling: string | null;
  blocked: Requirement[];
}

export function pendingRulings(f: Factory, ref: PlayRef): PendingRulings {
  const dir = playDir(f, ref);
  const p = join(dir, NEEDS_RULING);
  const text = existsSync(p) ? readFileSync(p, "utf8").trim() : "";
  return { needsRuling: text || null, blocked: blockedRequirements(dir) };
}

export function hasPendingRulings(r: PendingRulings): boolean {
  return Boolean(r.needsRuling) || r.blocked.length > 0;
}

function describePending(r: PendingRulings): string {
  const parts: string[] = [];
  if (r.needsRuling) parts.push("the planner's questions in needs-ruling.md");
  if (r.blocked.length) parts.push(`${r.blocked.length} blocked requirement${r.blocked.length === 1 ? "" : "s"} (${r.blocked.map((x) => x.key).join(", ")})`);
  return parts.join(" and ");
}

/** Record a human decision at a gate and move the play accordingly. */
export function decideGate(f: Factory, ref: PlayRef, d: GateDecision): Approval {
  const state = loadPlay(f, ref);
  const gateStage = d.gate === "A" ? "gate_a" : "gate_b";
  if (state.stage !== gateStage || state.status !== "gate") {
    throw new FactoryError(`${ref.client}/${ref.id} is not waiting at Gate ${d.gate} (stage ${state.stage}, status ${state.status})`);
  }
  if (d.decision === "rejected" && !d.comment?.trim()) {
    throw new FactoryError("A rejection needs a comment telling the planner what to change.");
  }
  if (d.approveReplan && (d.gate !== "A" || d.decision !== "rejected")) {
    throw new FactoryError("--approve on a decision applies to a Gate A rejection only: your ruling approves the replan. Gate B always needs your explicit approval.");
  }
  if (d.waiveFieldBudget !== undefined && (d.gate !== "A" || d.decision !== "approved")) {
    throw new FactoryError("--waive-field-budget applies only to an explicit Gate A approval.");
  }
  if (d.waiveFieldBudget !== undefined && (process.env.GW_STAGE || process.env.GW_PLAY)) {
    throw new FactoryError("--waive-field-budget requires a person at the terminal, outside a play stage.");
  }
  // Approving past open rulings would drop them: the person's rulings must be on record (and reach Build via feedback/).
  const pending = d.gate === "A" ? pendingRulings(f, ref) : { needsRuling: null, blocked: [] };
  if (d.decision === "approved" && hasPendingRulings(pending) && !d.comment?.trim()) {
    throw new FactoryError(
      `Gate A has decisions only you can make: ${describePending(pending)}. Approve with --comment "<your rulings>" (for example "1-4 as recommended"), or reject with --comment to replan.`,
    );
  }
  // An approved Gate A creates the play's prerequisites first; if that fails, nothing is approved.
  const artifactHash = gateHash(f, ref, d.gate);
  const fieldBudgetWaiver = d.gate === "A" && d.decision === "approved" ? applySetup(f, ref, artifactHash, d.waiveFieldBudget) : undefined;
  const approval = Approval.parse({
    gate: d.gate,
    decision: d.decision,
    by: d.by ?? process.env.USER ?? "human",
    at: nowIso(),
    comment: d.comment,
    artifactHash,
    fieldBudgetWaiver,
  });
  writeJson(approvalPath(f, ref, d.gate), signRecord(f.root, approval as unknown as Record<string, unknown>));
  appendEvent(f, ref, "gate.decided", { gate: d.gate, decision: d.decision, comment: d.comment }, gateStage);
  // What this play verified or heard from the client becomes precedent for the client's next plays.
  if (d.gate === "A" && d.decision === "approved") recordPrecedent(f, ref);
  if (d.decision === "approved" && hasPendingRulings(pending)) {
    // feedback/ is human authority that later stages obey, so it holds only the person's words; the planner's
    // own text stays in needs-ruling.md and requirements.json, named here for context.
    const answers = [
      pending.needsRuling ? "the planner's questions in needs-ruling.md" : "",
      pending.blocked.length ? `the blocked requirements in requirements.json (${pending.blocked.map((r) => `\`${r.key}\``).join(", ")})` : "",
    ].filter(Boolean);
    writeAtomic(
      join(playDir(f, ref), "feedback", `gate-A-rulings-${Date.now()}.md`),
      `# Gate A rulings by ${approval.by}, ${approval.at}\n\nThe plan was approved with these rulings, which answer ${answers.join(" and ")}. Build must follow them where they differ from plan.md.\n\n${d.comment!.trim()}\n`,
    );
  }

  if (d.decision === "rejected") {
    // Send the play back to Plan with the reviewer's feedback on disk.
    const feedback = join(playDir(f, ref), "feedback", `gate-${d.gate}-${Date.now()}.md`);
    writeAtomic(feedback, `# Gate ${d.gate} feedback\n\n${d.comment!.trim()}\n`);
    const back = d.gate === "A" ? "plan" : "build";
    // The planner's old questions are answered by this feedback; a replan that still needs one writes it again.
    if (d.gate === "A") rmSync(join(playDir(f, ref), NEEDS_RULING), { force: true });
    const autoApprove = d.approveReplan ? { gate: d.gate, by: approval.by, at: approval.at, comment: d.comment!.trim() } : undefined;
    savePlay(f, { ...state, stage: back, autoApprove });
    setStatus(f, loadPlay(f, ref), "ready", `Rejected at Gate ${d.gate}: replanning with feedback${autoApprove ? " (your ruling approves the replan)" : ""}`);
    return approval;
  }

  const next = nextStage(gateStage);
  if (!next) {
    setStatus(f, state, "done");
    return approval;
  }
  const moved = savePlay(f, { ...state, stage: next });
  if (!stageDef(next).implemented) {
    setStatus(f, moved, "blocked", `Gate ${d.gate} approved. The ${stageDef(next).title} stage is not implemented yet.`);
  } else {
    setStatus(f, moved, "ready", `Gate ${d.gate} approved`);
  }
  return approval;
}

/**
 * Reopen a gate that was already approved, from a play that stopped later (blocked or manual), e.g. when
 * Verify finds the approved contract needs a human ruling. Voids the approval (a signed `rejected` record
 * with the reason), writes the feedback the planner must obey, and sends the play back to Plan (A) or
 * Build (B). Rulings never edit the frozen contract directly: the planner revises it and the human
 * approves the gate again.
 */
/** Written by the planner when a replan needs a decision the person's ruling didn't cover. */
export const NEEDS_RULING = "needs-ruling.md";

export function reopenGate(f: Factory, ref: PlayRef, d: { gate: "A" | "B"; comment: string; by?: string; approve?: boolean }): void {
  if (d.approve && d.gate !== "A") throw new FactoryError("--approve applies to Gate A only; Gate B (publishing) always needs your explicit approval");
  const state = loadPlay(f, ref);
  const order = ["gate_a", "build", "verify", "audit", "gate_b", "publish", "document"];
  const gateStage = d.gate === "A" ? "gate_a" : "gate_b";
  if (state.status === "gate" && state.stage === gateStage) {
    throw new FactoryError(
      `${ref.client}/${ref.id} is waiting at Gate ${d.gate}, so there is nothing to reopen. Rule on it there: gw approve ${ref.client}/${ref.id} --gate ${d.gate} --comment "<rulings>", or gw reject ${ref.client}/${ref.id} --gate ${d.gate} --comment "<rulings>"${d.gate === "A" ? " [--approve]" : ""}`,
    );
  }
  if (state.status !== "blocked" && state.status !== "manual") {
    throw new FactoryError(`${ref.client}/${ref.id} is ${state.status}; reopen a gate only on a blocked or manual play (or reject it while it waits at the gate)`);
  }
  if (order.indexOf(state.stage) <= order.indexOf(gateStage)) {
    throw new FactoryError(`${ref.client}/${ref.id} hasn't passed Gate ${d.gate} (stage ${state.stage})`);
  }
  if (!d.comment.trim()) throw new FactoryError("Reopening a gate needs a comment: the rulings the planner must apply.");
  const voided = Approval.parse({
    gate: d.gate,
    decision: "rejected",
    by: d.by ?? process.env.USER ?? "human",
    at: nowIso(),
    comment: `Reopened from ${state.stage}: ${d.comment.trim()}`,
    artifactHash: gateHash(f, ref, d.gate),
  });
  writeJson(approvalPath(f, ref, d.gate), signRecord(f.root, voided as unknown as Record<string, unknown>));
  writeAtomic(join(playDir(f, ref), "feedback", `gate-${d.gate}-reopened-${Date.now()}.md`), `# Gate ${d.gate} reopened from ${state.stage}\n\n${d.comment.trim()}\n`);
  appendEvent(f, ref, "gate.reopened", { gate: d.gate, from: state.stage, comment: d.comment }, gateStage);
  const back = d.gate === "A" ? "plan" : "build";
  const kept = state.attempts.filter((a) => a.stage !== back || a.outcome === "success");
  rmSync(join(playDir(f, ref), NEEDS_RULING), { force: true });
  const autoApprove = d.approve ? { gate: d.gate, by: voided.by, at: voided.at, comment: d.comment.trim() } : undefined;
  savePlay(f, { ...state, stage: back, attempts: kept, buildLoops: 0, autoApprove, goLive: undefined, accepted: undefined, fixed: undefined });
  setStatus(f, loadPlay(f, ref), "ready", `Gate ${d.gate} reopened from ${state.stage}: replanning with feedback`);
}

/**
 * At Gate A, apply a pending `gw reopen --approve`: approve on the person's behalf (attributed to them,
 * citing their ruling) unless the planner wrote needs-ruling.md. Returns true when it approved.
 */
export function applyAutoApprove(f: Factory, ref: PlayRef): boolean {
  const play = loadPlay(f, ref);
  const auto = play.autoApprove;
  if (!auto || auto.gate !== "A" || play.stage !== "gate_a" || play.status !== "gate") return false;
  savePlay(f, { ...play, autoApprove: undefined });
  if (existsSync(join(playDir(f, ref), NEEDS_RULING))) return false;
  if (loadPrereqs(playDir(f, ref))?.fieldBudgetRequest) return false;
  try {
    decideGate(f, ref, { gate: "A", decision: "approved", by: auto.by, comment: `Approved by ruling (--approve, ${auto.at}): ${auto.comment}` });
  } catch (e) {
    if (!(e instanceof FieldBudgetError)) throw e;
    setStatus(f, loadPlay(f, ref), "gate", e.message);
    return false;
  }
  return true;
}
