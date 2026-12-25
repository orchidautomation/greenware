/**
 * Picking a play up where a killed gw left it (ORCHID-766). An answer or a gate decision is recorded in a file of its
 * own before the play moves, so a kill in between leaves it on disk and the play still waiting for it. `pickUp`
 * finishes that on the next run, `goesOn` tells every driver there is something to run, and `pickUpStep` suggests it.
 *
 * An approval is only ever finished for exactly what the person approved: decideGate runs again with the signed
 * approval's own hash and choices, so every check it makes is made again. What it refuses goes back to the gate.
 */
import { ClayUnavailableError } from "../clay/clayx.ts";
import { writeSignedRecord } from "./artifacts.ts";
import { type Factory, FactoryError } from "./factory.ts";
import { approvalPath, decideGate, loadApproval } from "./gates.ts";
import { inspectRun, type RunInspection } from "./lease.ts";
import type { Next } from "./next.ts";
import { pipelineFor, stageDef } from "./pipeline.ts";
import { loadPlay, type PlayRef, readEvents, refString, setStatus } from "./play.ts";
import { loadQuestions, openQuestions, syncQuestionsMd } from "./questions.ts";
import { quoteArg } from "./reasons.ts";
import { Approval, type PlayState } from "./schemas.ts";
import { pendingBuildTodos } from "./setup.ts";

/** Who a record says decided when it was gw itself: its own words are never suggested to the person as theirs. */
const GW = "greenware";
/** What reopenGate records: the words of a reopening, which is never a rejection cut short at the gate itself. */
const REOPENED = /^Reopened from \w+: ([\s\S]+)$/;

/** Clarify has asked its questions and none is open any more. */
export function answered(f: Factory, play: PlayState): boolean {
  if (play.stage !== "clarify") return false;
  const q = loadQuestions(f, play);
  return q !== null && openQuestions(q).length === 0;
}

/** Up to v0.20.1 an approval or a rejection saved the next stage first and its status after: killed in between, the play says it waits at a gate where there is none. */
const halfMoved = (play: PlayState): boolean => play.status === "gate" && !stageDef(play.stage, play.deliverable).gate;

/** The signed decision given at the gate the play still waits at, or null. One from an earlier visit is older than the last stage that ran. */
function decidedHere(f: Factory, play: PlayState): Approval | null {
  const gate = play.status === "gate" ? stageDef(play.stage, play.deliverable).gate : undefined;
  const a = gate ? loadApproval(f, play, gate) : null;
  const ran = play.attempts.at(-1)?.endedAt;
  return a && a.gate === gate && (!ran || a.at >= ran) ? a : null;
}

/** An approval on record that the play hasn't moved on. A standing --approve (`autoApprove`) has its own way to be applied again. */
function unapplied(f: Factory, play: PlayState): Approval | null {
  if (play.autoApprove) return null;
  const a = decidedHere(f, play);
  return a?.decision === "approved" ? a : null;
}

/** Whether running the play gets it further: it is ready, or a kill left something to finish. */
export function goesOn(f: Factory, play: PlayState): boolean {
  if (play.status === "ready") return true;
  if (play.status === "waiting_human") return answered(f, play);
  return halfMoved(play) || unapplied(f, play) !== null;
}

/** The approval no longer counts, and who gave it and why stays on record. */
export function voidApproval(f: Factory, ref: PlayRef, gate: "A" | "B", why: string): void {
  const a = loadApproval(f, ref, gate);
  if (!a) return;
  const voided = Approval.parse({ ...a, mac: undefined, decision: "rejected", by: GW, comment: `${a.by}'s approval didn't apply: ${why}` });
  writeSignedRecord(f, approvalPath(f, ref, gate), "approval", voided as unknown as Record<string, unknown>);
}

const UNAVAILABLE = "Clay was unavailable while applying your approval";
/** Whether a driver that runs by itself should try: not over and over while Clay is away. `gw run` tries again. */
export const goesOnUnasked = (f: Factory, play: PlayState): boolean => goesOn(f, play) && !play.statusMessage?.includes(UNAVAILABLE);

/** Finish what a kill cut short. A play with nothing to finish comes back as it is. The caller holds the play's lease. */
export function pickUp(f: Factory, play: PlayState): PlayState {
  if (play.status === "waiting_human" && answered(f, play)) {
    syncQuestionsMd(f, play); // written after questions.json, so it may still show them open
    return setStatus(f, play, "ready", "All questions answered");
  }
  // Every stage after a gate checks that gate's approval itself, so this only lets it be asked.
  if (halfMoved(play)) return setStatus(f, play, "ready", "Interrupted: an earlier gw stopped while it moved the play; gw run resumes");
  const a = unapplied(f, play);
  if (!a) return play;
  const pending = play.deliverable === "workflow" && a.gate === "A" ? pendingBuildTodos(f, play).map((x) => x.key) : null;
  try {
    decideGate(f, play, {
      gate: a.gate,
      decision: "approved",
      recorded: a,
      expectedArtifactHash: a.artifactHash,
      by: a.by,
      comment: a.comment,
      asIs: true, // gw already took these words, or was told to let them stand
      waiveGold: a.waiveGold,
      acceptUnverified: a.acceptUnverified,
      acceptFailed: a.acceptFailed,
      waiveFieldBudget: a.fieldBudgetWaiver?.token,
      waiveFieldMap: a.fieldMapWaiver?.token,
      allowTables: a.tableConsent?.uses,
      ackLive: a.acknowledgedLive?.map((x) => x.id),
      ackNoStandards: a.acknowledgedNoStandards,
      // One done since needs no word any more, and naming it would be refused.
      ackTodos: pending ? a.acknowledgedTodos?.filter((k) => pending.includes(k)) : a.acknowledgedTodos,
    });
  } catch (e) {
    const now = loadPlay(f, play);
    const was = (now.statusMessage ?? `Gate ${a.gate}`).split(` · ${UNAVAILABLE}`)[0]!;
    if (e instanceof ClayUnavailableError) return setStatus(f, now, "gate", `${was} · ${UNAVAILABLE} (${e.message}); it still stands, and gw run ${refString(play)} tries again`);
    if (!(e instanceof FactoryError)) throw e;
    // The play first: killed before the approval is voided, it is only checked, and refused, once more.
    const back = setStatus(f, now, "gate", `Greenware was stopped before it applied your approval, and it no longer applies: ${e.message.split("\n")[0]} · ${was}`);
    voidApproval(f, play, a.gate, e.message);
    return back;
  }
  return loadPlay(f, play);
}

/** The next step of a play a kill left half-way, or null. */
export function pickUpStep(f: Factory, play: PlayState, inspected?: RunInspection): Next | null {
  const ref = refString(play);
  const run = (): RunInspection => inspected ?? inspectRun(f, play);
  if (halfMoved(play) || unapplied(f, play)) {
    const r = run();
    if (r.state === "live") return { action: "wait", command: `gw wait ${ref}`, needsHuman: false, reason: `pid ${r.lease!.pid} on ${r.lease!.host} is applying the decision` };
    const waits = play.statusMessage?.includes(UNAVAILABLE) ? "Clay was unavailable, so the approval on record isn't applied yet" : "Greenware was stopped before the decision on record moved the play";
    return { action: "run", command: `gw run ${ref} --detach`, needsHuman: false, reason: `${waits}: running it does that, and goes on. If anything approved has changed since, it waits at the gate again` };
  }
  const again = (command: string, gate: "A" | "B", comment: string): Next => ({
    action: command === "reject" ? "reject_gate" : "reopen",
    command: `gw ${command} ${ref} --gate ${gate}${comment}`,
    needsHuman: true,
    reason: `Greenware was stopped before it finished ${command === "reject" ? "rejecting" : "reopening"} Gate ${gate}: this is the same decision again, in the words on record`,
  });
  const words = (a: Approval) => quoteArg((a.comment ?? "").trim());
  const here = decidedHere(f, play);
  if (here?.decision === "rejected" && here.by !== GW && !REOPENED.test(here.comment ?? "") && run().state !== "live") {
    const said = readEvents(f, play).filter((e) => e.type === "gate.decided" && e.data.gate === here.gate && e.ts >= here.at).at(-1)?.data as { to?: string; rows?: string[] } | undefined;
    const step = again("reject", here.gate, `${said?.to ? ` --to ${said.to}` : ""}${said?.rows?.length ? ` --rows ${said.rows.join(",")}` : ""} --comment ${words(here)}`);
    return said ? step : { ...step, reason: `${step.reason}. Add --to if it named a stage` };
  }
  if (["blocked", "manual", "stopped"].includes(play.status)) {
    const order = pipelineFor(play.deliverable);
    const at = order.findIndex((s) => s.id === play.stage);
    for (const s of order.slice(0, Math.max(at, 0)).reverse()) {
      const a = s.gate ? loadApproval(f, play, s.gate) : null;
      const said = a && a.decision === "rejected" && a.by !== GW ? REOPENED.exec(a.comment ?? "")?.[1] : undefined;
      if (said) return again("reopen", s.gate!, ` --comment ${quoteArg(said)}`);
    }
  }
  return null;
}
