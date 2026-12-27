import { existsSync } from "node:fs";
import { join } from "node:path";
import { writeArtifact } from "./artifacts.ts";
import type { Factory } from "./factory.ts";
import { moveAudienceChanges } from "./gate-asks.ts";
import { gateDecisions, renderDecisions } from "./gate-decisions.ts";
import { gateHash, loadApproval } from "./gates.ts";
import { canonical } from "./integrity.ts";
import { PlayBusyError, withPlayLease } from "./lease.ts";
import { rawPrereqs } from "./open-settings.ts";
import { appendEvent, loadPlay, type PlayRef, playDir, savePlay } from "./play.ts";
import { leadPlan, repsQuestion, withRepsDecision } from "./play-reps.ts";
import type { PlayState } from "./schemas.ts";

/** What a waiting play says of itself while a question is open, and once none is (toGate). */
export const NEEDS_RULING_SAYS = 'the planner needs a ruling (needs-ruling.md): approve with --comment "<rulings>" or reject';
export const REVIEW_SAYS = "review spec, contract and plan, then approve or reject";

const waits = (play: PlayState): boolean => play.stage === "gate_a" && play.status === "gate";

/** The play's question about the client's reps, when the list has it another way now than prereqs.json does. */
function moved(f: Factory, play: PlayState): { now: Record<string, unknown> | null } | null {
  const q = waits(play) ? repsQuestion(f, play) : null;
  // A list that can't be read says nothing about who is on it: the review leads with that.
  return q?.now === undefined || canonical(q.now) === canonical(q.was) ? null : { now: q.now };
}

/** Whether an approval of the files as they are is on record: gw was stopped before it applied it, and that is about this question. */
const approved = (f: Factory, play: PlayState): boolean => {
  const a = loadApproval(f, play, "A");
  return a?.decision === "approved" && !a.voided && a.artifactHash === gateHash(f, play, "A");
};

/**
 * Makes the question about the client's reps follow their list while a play waits at Gate A (ORCHID-793): gone once
 * every deal owner is on it, else about those who are missing. It is written where Plan put it, so the review, the
 * approval's hash and Build all read the same one. Every surface that shows the gate, or decides it, calls this first.
 * Never while another gw works on the play, after an approval, or for a stage. Returns whether the question changed.
 */
export function followReps(f: Factory, ref: PlayRef): boolean {
  if (process.env.GW_STAGE || process.env.GW_PLAY || !moved(f, loadPlay(f, ref))) return false;
  try {
    return withPlayLease(f, ref, () => {
      const play = loadPlay(f, ref);
      const change = moved(f, play);
      if (!change || approved(f, play)) return false;
      const dir = playDir(f, play);
      const before = gateHash(f, play, "A");
      const { decisions, ...rest } = rawPrereqs(dir)!;
      const next = withRepsDecision(decisions, change.now);
      writeArtifact(dir, "prereqs.json", { ...rest, decisions: next });
      if (existsSync(join(dir, "plan.md"))) leadPlan(f, play);
      moveAudienceChanges(f, play, before, gateHash(f, play, "A"));
      const planAsks = renderDecisions(dir, play.deliverable, play.planAsks?.aside);
      const says = play.statusMessage;
      const open = gateDecisions(dir, play.deliverable, planAsks.aside).length > 0;
      savePlay(f, { ...loadPlay(f, play), planAsks, ...(says ? { statusMessage: open ? says.replace(REVIEW_SAYS, NEEDS_RULING_SAYS) : says.replace(NEEDS_RULING_SAYS, REVIEW_SAYS) } : {}) });
      // Owner IDs stay in the question itself: the log says how many.
      const n = Array.isArray(change.now?.owners) ? change.now.owners.length : 0;
      appendEvent(f, play, "note", { message: `The client's rep list changed, and Gate A's question about it with it: ${!change.now ? "every deal owner is on the list, so it isn't asked" : n ? `it asks about ${n} deal owner${n === 1 ? "" : "s"}` : "it asks who the reps are"}` }, play.stage);
      return true;
    });
  } catch (e) {
    // Whoever has the play now reads the list itself, and the next look here does.
    if (e instanceof PlayBusyError) return false;
    throw e;
  }
}
