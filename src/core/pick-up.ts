/**
 * Picking a play up where a killed gw left it (ORCHID-766). An answer or a gate decision is recorded in a file of its
 * own before the play moves, so a kill in between leaves it on disk and the play still waiting for it. `pickUp`
 * finishes that on the next run, `goesOn` tells every driver there is something to run, and `pickUpStep` suggests it.
 *
 * An approval is only ever finished for exactly what the person approved: decideGate runs again with the signed
 * approval's own hash and choices, so every check it makes is made again. What it refuses goes back to the gate.
 */
import { type ClayCallResult, ClayUnavailableError, clayx, throwIfClayUnavailable, unansweredCalls } from "../clay/clayx.ts";
import { writeSignedRecord } from "./artifacts.ts";
import { previewCuts } from "./cuts.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import { earlierPublish, personSaidGo } from "./earlier-publish.ts";
import { nowIso } from "./fsutil.ts";
import { approvalPath, decideGate, loadApproval, reasonOnRecord, tellVoided } from "./gates.ts";
import { holderName, inspectRun, type RunInspection } from "./lease.ts";
import { gateBAudienceNote } from "./live-audience.ts";
import type { Next } from "./next.ts";
import { countOthers } from "./overlap.ts";
import { pipelineFor, stageDef } from "./pipeline.ts";
import { loadPlay, type PlayRef, readEvents, refString, setStatus } from "./play.ts";
import { loadQuestions, openQuestions, syncQuestionsMd } from "./questions.ts";
import { quoteArg } from "./reasons.ts";
import { Approval, type PlayState } from "./schemas.ts";
import { shownBack } from "./secrets.ts";
import { hiddenIn } from "./kept-addresses.ts";
import { pendingBuildTodos } from "./setup.ts";
import { MAX_DEAD_MS } from "./wait-out.ts";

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

/** The newest decision at a gate the play is past, or on its way back from: the one a half-saved move belongs to. */
function lastDecision(f: Factory, play: PlayState): Approval | null {
  return (["A", "B"] as const).flatMap((g) => loadApproval(f, play, g) ?? []).sort((a, b) => b.at.localeCompare(a.at))[0] ?? null;
}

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

/**
 * The approval no longer counts. Who gave it, their words and their reasons stay on the record, and in the play's history.
 * The record first: cut short there, the approval has ended, and `tellVoided` finishes the history later.
 */
export function voidApproval(f: Factory, ref: PlayRef, gate: "A" | "B", why: string): void {
  const a = loadApproval(f, ref, gate);
  if (a?.decision !== "approved") return;
  const voided = Approval.parse({ ...a, mac: undefined, decision: "rejected", voided: { at: nowIso(), why: reasonOnRecord(why) } });
  writeSignedRecord(f, approvalPath(f, ref, gate), "approval", voided as unknown as Record<string, unknown>);
  tellVoided(f, ref, voided);
}

/**
 * A person stops the play: an approval that was recorded and not applied ends with it, before anything else of the
 * stop is written. Returns the play to stop, back at the gate where v0.20.1 had half moved it on.
 */
export function endUnapplied(f: Factory, play: PlayState, why: string): PlayState {
  const half = halfMoved(play) ? lastDecision(f, play) : null;
  const a = half?.decision === "approved" ? half : unapplied(f, { ...play, autoApprove: undefined });
  if (!a) return play;
  voidApproval(f, play, a.gate, why);
  return half ? { ...play, stage: a.gate === "A" ? "gate_a" : "gate_b", statusMessage: `Gate ${a.gate}: the approval on record ended when the play was stopped; review it and decide again` } : play;
}

/** The person's words with an approval that didn't apply, so they aren't lost with it. */
export const wordsOf = (a: Approval): string => {
  const said = [a.comment, a.waiveGold, a.acceptUnverified, a.acceptFailed].flatMap((x) => (x?.trim() ? [`"${shownBack(x, 200)}"`] : []));
  return said.length ? ` · what you said with it: ${said.join(", ")}` : "";
};

const UNAVAILABLE = "Clay was unavailable while applying your approval";
/** What stands between why a gate asks again and the gate's own line, which is all of the message the next one keeps. */
const AGAIN = " · It waits at the gate again · ";
export const asksAgain = (why: string, own: string): string => `${why}${AGAIN}${own}`;
const ownLine = (message: string): string => message.split(AGAIN).at(-1)!.split(` · ${UNAVAILABLE}`)[0]!;

/**
 * The same for a run that names no play. A decision left more than a day ago isn't applied by itself, as a run that died
 * then isn't started again (wait-out.ts): `gw run <play>` still does it.
 */
export function goesOnInTime(f: Factory, play: PlayState, now = Date.now()): boolean {
  if (!goesOn(f, play) || earlierPublish(f, play)) return false;
  const left = halfMoved(play) ? lastDecision(f, play) : play.status === "gate" ? decidedHere(f, play) : null;
  return !left || now - Date.parse(left.at) <= MAX_DEAD_MS;
}
/** In Herdr, gw retry leaves the start to the play's window: that one carries out the person's word. */
const saidGoHere = (f: Factory, play: PlayState): boolean => f.config.runner === "herdr" && play.status === "ready" && personSaidGo(play);
/** Whether a driver that runs by itself should try: not over and over while Clay is away. `gw run` tries again. */
export const goesOnUnasked = (f: Factory, play: PlayState): boolean => (goesOnInTime(f, play) || saidGoHere(f, play)) && !play.statusMessage?.includes(UNAVAILABLE);

/** A person's free read of Clay. One Clay didn't answer is thrown: it is not a number that moved. */
const reader = (f: Factory, play: PlayState) => (args: string[]): ClayCallResult => {
  const r = clayx(args, { factory: f, client: loadClient(f, play.client), stage: "human", play, mode: f.config.clay });
  throwIfClayUnavailable(r);
  return r;
};

/** The plan's audiences, counted again when Gate B is reached: a yes there is given on today's numbers, not on Gate A's. While Clay can't say, those stay, and the review says so. */
export function countAtGateB(f: Factory, play: PlayState): void {
  try {
    previewCuts(f, play, reader(f, play), "B");
  } catch (e) {
    if (!(e instanceof ClayUnavailableError)) throw e;
  }
}

/** Every number the gate goes by, asked of Clay again: the audiences of the plan, the ones its triggers run on, and what it shares with other plays. */
function recount(f: Factory, play: PlayState, gate: "A" | "B"): void {
  const read = reader(f, play);
  previewCuts(f, play, read, gate);
  if (gate === "B") gateBAudienceNote(f, play, read);
  countOthers(f, play, read);
}

/** Finish what a kill cut short. A play with nothing to finish comes back as it is. The caller holds the play's lease. */
export function pickUp(f: Factory, play: PlayState): PlayState {
  if (play.status === "waiting_human" && answered(f, play)) {
    syncQuestionsMd(f, play); // written after questions.json, so it may still show them open
    return setStatus(f, play, "ready", "All questions answered");
  }
  // Every stage after a gate checks that gate's approval itself, so this only lets it be asked.
  if (halfMoved(play)) {
    // A rejection at Gate B with no build loop left stops the play for a person. v0.20.1 saved the count and not the stop.
    const last = lastDecision(f, play);
    const max = f.config.maxBuildLoops;
    if (last?.gate === "B" && last.decision === "rejected" && play.buildLoops >= max) {
      return setStatus(f, play, "manual", `Rejected at Gate B: back to ${stageDef(play.stage, play.deliverable).title} with feedback · no build loop left (${play.buildLoops} of ${max} used); gw retry ${refString(play)} --from ${play.stage} for a fresh loop budget`);
    }
    return setStatus(f, play, "ready", "Interrupted: an earlier gw stopped while it moved the play; gw run resumes");
  }
  const a = unapplied(f, play);
  if (!a) {
    tellVoided(f, play, decidedHere(f, play));
    return play;
  }
  /** What they accepted by approving is on record as that, never as words or a flag of theirs. */
  const byYes = (kind: string) => a.acceptedByYes?.some((x) => x.kind === kind);
  const pending = play.deliverable === "workflow" && a.gate === "A" ? pendingBuildTodos(f, play).map((x) => x.key) : null;
  const asked = unansweredCalls();
  try {
    if (play.deliverable === "workflow") recount(f, play, a.gate);
    decideGate(f, play, {
      gate: a.gate,
      decision: "approved",
      recorded: a,
      // Gate B: the review of the draft's steps they read, held against what Clay shows now. Without steps, the files alone.
      expectedArtifactHash: a.gate === "A" ? a.reviewHash : a.review?.hash ?? a.artifactHash,
      updateAudiences: a.updatedAudiences,
      withoutLists: a.withoutLists,
      by: a.by,
      comment: a.comment,
      asIs: true, // gw already took these words, or was told to let them stand
      waiveGold: a.waiveGold,
      acceptUnverified: a.acceptUnverified,
      acceptFailed: a.acceptFailed,
      waiveFieldBudget: byYes("field_budget") ? undefined : a.fieldBudgetWaiver?.token,
      waiveFieldMap: a.fieldMapWaiver?.token,
      allowTables: a.tableConsent?.uses,
      ackLive: a.acknowledgedLive?.map((x) => x.id),
      ackNoStandards: a.acknowledgedNoStandards,
      // One done since needs no word any more, and naming it would be refused.
      ackTodos: pending ? a.acknowledgedTodos?.filter((k) => pending.includes(k)) : a.acknowledgedTodos,
    });
  } catch (e) {
    const now = loadPlay(f, play);
    const was = ownLine(now.statusMessage ?? `Gate ${a.gate}`);
    if (!(e instanceof FactoryError)) throw e;
    // Clay can be lost at any read of the way. A refusal made of a read it never answered says nothing about the plan or the draft.
    const away = e instanceof ClayUnavailableError || unansweredCalls() > asked;
    // At Gate B, publishing is next: while Clay can't say what is live, or who it reaches, the person is asked again.
    if (away && a.gate === "A") return setStatus(f, now, "gate", `${was} · ${UNAVAILABLE} (${e instanceof ClayUnavailableError ? e.message.split("\n")[0] : "it stopped answering partway"}); it still stands, and gw run ${refString(play)} tries again`);
    // The approval first: once refused, it is never tried again, whatever is put back.
    const why = !away || e.message.startsWith("Clay is unavailable") ? e.message : `Clay is unavailable, so what the gate showed can't be checked${e instanceof ClayUnavailableError ? `: ${e.message}` : ""}`;
    voidApproval(f, play, a.gate, why);
    return setStatus(f, now, "gate", asksAgain(`Greenware was stopped before it applied your approval, and it no longer applies: ${reasonOnRecord(why)}${wordsOf(a)}`, was));
  }
  return loadPlay(f, play);
}

/** The next step of a play a kill left half-way, or null. */
export function pickUpStep(f: Factory, play: PlayState, inspected?: RunInspection): Next | null {
  const ref = refString(play);
  const run = (): RunInspection => inspected ?? inspectRun(f, play);
  if (halfMoved(play) || unapplied(f, play)) {
    const r = run();
    if (r.state === "live") return { action: "wait", command: `gw wait ${ref}`, needsHuman: false, reason: `${holderName(r.lease!)} is applying the decision` };
    const waits = play.statusMessage?.includes(UNAVAILABLE) ? "Clay was unavailable, so the approval on record isn't applied yet" : "Greenware was stopped before the decision on record moved the play";
    return { action: "run", command: `gw run ${ref} --detach`, needsHuman: false, reason: `${waits}: running it does that, and goes on. If anything approved has changed since, it waits at the gate again` };
  }
  const again = (command: string, gate: "A" | "B", comment: string): Next => ({
    action: command === "reject" ? "reject_gate" : "reopen",
    command: `gw ${command} ${ref} --gate ${gate}${comment}`,
    needsHuman: true,
    reason: `Greenware was stopped before it finished ${command === "reject" ? "rejecting" : "reopening"} Gate ${gate}: this is the same decision again, in the words on record`,
  });
  const words = (a: Approval) => quoteArg(hiddenIn(f, play, (a.comment ?? "").trim()));
  const here = decidedHere(f, play);
  if (here?.decision === "rejected" && !here.voided && here.by !== GW && !REOPENED.test(here.comment ?? "") && run().state !== "live") {
    const { to, rows, approve, asIs } = here.sentBack ?? {};
    const step = again("reject", here.gate, `${to ? ` --to ${to}` : ""}${rows ? ` --rows ${rows.join(",")}` : ""} --comment ${words(here)}${approve ? " --approve" : ""}${asIs ? " --as-is" : ""}`);
    return here.sentBack ? step : { ...step, reason: `${step.reason}. An earlier gw kept only the comment: add --to, --rows or --approve if you gave them` };
  }
  if (["blocked", "manual", "stopped"].includes(play.status)) {
    const order = pipelineFor(play.deliverable);
    const at = order.findIndex((s) => s.id === play.stage);
    for (const s of order.slice(0, Math.max(at, 0)).reverse()) {
      const a = s.gate ? loadApproval(f, play, s.gate) : null;
      const said = a && a.decision === "rejected" && !a.voided && a.by !== GW ? REOPENED.exec(a.comment ?? "")?.[1] : undefined;
      if (said) return again("reopen", s.gate!, ` --comment ${quoteArg(hiddenIn(f, play, said, true))}${a!.sentBack?.approve ? " --approve" : ""}${a!.sentBack?.asIs ? " --as-is" : ""}`);
    }
  }
  return null;
}
