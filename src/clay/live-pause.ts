import { loadPause } from "../core/pause-record.ts";
import type { ClayCallOptions } from "./clayx.ts";

/** What `gw pause` and `gw resume` may send: one status change, of one start their signed record names. */
export interface LivePause {
  action: "pause" | "resume";
}

const INPUT = {
  "workflows triggers update": { pause: '{"status":"paused"}', resume: '{"status":"live"}' },
  "schedules update": { pause: '{"status":"paused"}', resume: '{"status":"active"}' },
} as const;

/** The exact arguments that pause or resume one start. */
export function pauseArgs(kind: "trigger" | "schedule", action: LivePause["action"], id: string): string[] {
  const command = kind === "trigger" ? "workflows triggers update" : "schedules update";
  return [...command.split(" "), id, "--input", INPUT[command][action]];
}

/**
 * Why a pause or resume may not be sent, or null. It is a person's: refused inside any stage, with any other
 * allowance, for another client's play, and for an id the play's signed pause record doesn't name (a resume, only one
 * the pause itself stopped; a pause of something that isn't the play's own, only one a person agreed to by name). The arguments are exact, so nothing else about a trigger can ride along, and
 * `--resume-paused-runs` can't be sent at all.
 */
export function livePauseDenial(o: ClayCallOptions, command: string, args: readonly string[], help: boolean): string | null {
  const { action } = o.livePause!;
  if (process.env.GW_STAGE || process.env.GW_PLAY || process.env.GW_STAGE_PROOF) return "pausing or resuming a live workflow is a person's: it can't come from inside a play stage";
  if (help || o.personConfirmed || o.acknowledgedUnowned || o.engineGoLive || o.engineSubmission || o.engineSegmentSave || o.engineSearchId || o.engineSignalCreate || o.consentedAudienceUpdate) return "a pause or resume carries no other allowance";
  if (o.stage !== "human" || !o.play || o.play.client !== o.client.id) return "a live workflow is paused or resumed only by a person, for a play of this client";
  const kind = command === "workflows triggers update" ? "trigger" : command === "schedules update" ? "schedule" : null;
  if (!kind) return "a pause or resume only changes the status of a trigger or a schedule";
  const id = args[command.split(" ").length] ?? "";
  const expected = /^[A-Za-z0-9_-]+$/.test(id) ? pauseArgs(kind, action, id) : [];
  if (args.length !== expected.length || args.some((a, i) => a !== expected[i])) return "a pause or resume sends exactly one status and nothing else";
  let record: ReturnType<typeof loadPause>;
  try {
    record = loadPause(o.factory, o.play);
  } catch (e) {
    return (e as Error).message;
  }
  const start = record?.starts.find((s) => s.kind === kind && s.id === id);
  if (!record || !start) return `${id} is not in this play's pause record`;
  if (record.mode !== o.mode || record.workspaceId !== o.client.clayWorkspaceId) return "the pause record is of another workspace";
  if (action === "pause" && !start.own && !start.agreed) return `${id} isn't this play's own, and nobody agreed to stop it`;
  if (action === "resume" && (!start.ours || !record.resuming?.includes(id))) return `${id} was not stopped by this play's pause, or its resume was not confirmed`;
  return null;
}
