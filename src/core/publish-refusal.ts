import { z } from "zod";
import { definitelyNotAccepted } from "../clay/clayx.ts";
import { SETTLE_S } from "./draft-lock.ts";
import type { Factory } from "./factory.ts";
import { loadApproval } from "./gates.ts";
import { readLedger } from "./ledger.ts";
import { refString } from "./play.ts";
import type { PlayState } from "./schemas.ts";

/**
 * Whether Clay refused a publish because of the draft, which Build can fix, or for another reason, which only a retry
 * or a person can (ORCHID-770). Clay's help documents no refusal of its own for a bad draft, so nothing here goes by its
 * wording: what doesn't clearly name the draft stays at Publish.
 */

/** What Clay found wrong with the draft, in its words, when it refused to publish it. */
export interface DraftRefusal {
  reasons: string[];
  /** Clay passes the tested draft and refuses it only with golive.md's edits in: Build has nothing to fix, the plan does. */
  goLive?: boolean;
}

/** How a stop starts when only golive.md's edits keep the draft from being published (next.ts reads it). */
export const GO_LIVE_REFUSED = "Clay refused to publish the draft with golive.md's edits in it";

/** What gw itself sent with the call. A refusal of one of these is about the command, not the draft. */
const SENT = new Set(["workflowid", "name", "notes", "launchsequences", "nolaunchsequences", "nodegroupid", "groupid", "requestid", "approval"]);
const ABOUT_ARGUMENTS = /unknown (option|command)|required (option|argument)|argument (missing|is required|is invalid)|too many arguments|\b(workflowId|nodeGroupId|requestId)\b|--[a-z]/i;

const Refusal = z.object({
  error: z.object({
    code: z.literal("validation_error"),
    message: z.string().trim().min(1),
    details: z.object({ issues: z.array(z.object({ field: z.string().optional(), message: z.string() })).optional() }).nullish(),
  }),
});

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 400);

/** Clay's reasons when it answered that the draft can't be published; null for every other failure, and when it can't be told. */
export function draftRefusal(r: { exitCode: number; stderr: string; denied?: string }): string[] | null {
  // `denied`: gw stopped the call before Clay saw it (a lock, the workspace check).
  if (r.exitCode !== 2 || r.denied !== undefined) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(r.stderr.trim().split("\n").at(-1) ?? "");
  } catch {
    return null;
  }
  const parsed = Refusal.safeParse(raw);
  if (!parsed.success) return null;
  const { message, details } = parsed.data.error;
  const issues = details?.issues ?? [];
  if (ABOUT_ARGUMENTS.test(message)) return null;
  if (issues.some((i) => SENT.has((i.field ?? "").replace(/^(input|body|params)\./, "").replace(/[^a-z]/gi, "").toLowerCase()) || ABOUT_ARGUMENTS.test(i.message))) return null;
  return issues.length ? issues.map((i) => oneLine(i.field ? `${i.message} (${i.field})` : i.message)) : [oneLine(message)];
}

/** Calls under this Gate B approval that may still turn the workflow on. */
export interface EarlierPublishes {
  /** Approval requests Clay held a publish on: one nobody decided publishes the moment somebody approves it. */
  held: string[];
  /** How long until a call without a clear answer has had SETTLE_S to land. */
  waitMs: number;
  /** Another process is still sending one. */
  running: boolean;
}

export function earlierPublishes(f: Factory, play: PlayState, now = Date.now()): EarlierPublishes {
  const since = loadApproval(f, play, "B")?.at ?? "";
  const ledger = readLedger(f, play.client);
  const mine = (c: { ts: string; play: string | null; stage: string; mode: string; args: string[] }) =>
    c.play === refString(play) && c.stage === "publish" && c.mode === f.config.clay && c.ts >= since && ["workflows publish", "approvals approve"].includes(c.args.slice(0, 2).join(" "));
  const calls = ledger.calls.filter(mine);
  const lost = [...ledger.interrupted, ...ledger.resolved.filter((c) => c.resolution.outcome === "happened")].filter(mine);
  const inFlight = ledger.inFlight.filter(mine);
  const held = [
    ...calls.flatMap((c) => c.heldPublish ?? []),
    ...[...calls, ...lost, ...inFlight].flatMap((c) => (c.args[0] === "approvals" && c.args[2] ? [c.args[2]] : [])),
  ];
  // A held publish ran nothing by itself; every other one Clay didn't clearly refuse may be on its way.
  const unclear = [...calls.filter((c) => !c.heldPublish && !definitelyNotAccepted({ exitCode: c.exitCode, denied: c.denied ?? undefined })), ...lost];
  const last = Math.max(0, ...unclear.map((c) => Date.parse(c.ts)));
  return { held: [...new Set(held)], waitMs: Math.min(SETTLE_S * 1000, Math.max(0, last + SETTLE_S * 1000 - now)), running: inFlight.length > 0 };
}
