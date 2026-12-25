import { z } from "zod";
import { definitelyNotAccepted } from "../clay/clayx.ts";
import type { Factory } from "./factory.ts";
import { nowIso, sha256 } from "./fsutil.ts";
import { loadApproval } from "./gates.ts";
import { canonical } from "./integrity.ts";
import { readLedger } from "./ledger.ts";
import { refString } from "./play.ts";
import type { PlayState, SnapshotRecord } from "./schemas.ts";

/**
 * Whether Clay refused a publish because of the draft, which Build can fix, or for another reason, which only a retry
 * or a person can (ORCHID-770). Clay's help documents no refusal of its own for a bad draft, so nothing here goes by its
 * wording: what neither names a step of the draft nor comes with a failed validation of it stays at Publish.
 */

/** What Clay found wrong with the draft, in its words, when it refused to publish it (capReasons). */
export interface DraftRefusal {
  reasons: string[];
  /** Clay passes the tested draft and refuses it only with golive.md's edits in: Build has nothing to fix, the plan does. */
  goLive?: boolean;
}

/** How a stop starts when only golive.md's edits keep the draft from being published (next.ts reads it). */
export const GO_LIVE_REFUSED = "Clay refused to publish the draft with golive.md's edits in it";

/** How a stop says that Clay's answer doesn't show whether the draft is at fault (next.ts reads it). */
export const UNCLEAR = "It isn't clear whether the draft is the reason";

/** How a stop starts when Build changed the draft and Clay gave the same reason again (next.ts reads it). */
export const SAME_REFUSAL = "Clay refused the rebuilt draft for the same reason as the one before it";

/** What gw itself sent with the call. A refusal of one of these is about the command, not the draft. */
const SENT = new Set(["workflowid", "name", "notes", "launchsequences", "nolaunchsequences", "nodegroupid", "groupid", "requestid", "approval"]);
const ABOUT_ARGUMENTS = /unknown (option|command)|required (option|argument)|argument (missing|is required|is invalid)|too many arguments|\b(workflowId|nodeGroupId|requestId)\b|--[a-z]/i;
/** The plan, the bill, the login or a right somebody lacks: no change of the draft helps. */
const ABOUT_ACCESS = /\byour (current )?(plan|subscription|tier|workspace|account|role|seat)\b|\b(plan|subscription|tier)\b.{0,40}\b(include|allow|support|limit|upgrade)|\bupgrade\b|\bbilling\b|\bpayment\b|\binvoice\b|\btrial\b|\bpermission|\bpermitted\b|\bnot allowed to\b|\bunauthori[sz]ed\b|\bforbidden\b|\baccess (is )?denied\b|\bhave access\b|\bno access\b|\bquota\b|\b(out of|insufficient|enough) credits\b|\brate limit|\btoo many requests\b|\b(log|sign) ?in\b|\bsession (has )?expired\b|\bapi key\b/i;

const Refusal = z.object({
  error: z.object({
    code: z.literal("validation_error"),
    message: z.string().trim().min(1),
    details: z.object({ issues: z.array(z.object({ field: z.string().optional(), message: z.string() })).optional() }).nullish(),
  }),
});

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 400);

/** Enough to fix a draft by; Clay can list one per step and input. */
const MAX_REASONS = 10;
export function capReasons(reasons: string[]): string[] {
  const all = [...new Set(reasons)];
  return all.length > MAX_REASONS ? [...all.slice(0, MAX_REASONS), `${all.length - MAX_REASONS} more reasons Clay gave are left out here`] : all;
}

/** Two refusals give the same reason, whatever ids Clay put in it. */
export const sameReason = (a: string | undefined, b: string | undefined): boolean => {
  const bare = (s: string) => s.replace(/\b[a-z]+_[A-Za-z0-9]{4,}\b/g, "").toLowerCase().trim();
  return a !== undefined && b !== undefined && bare(a) === bare(b);
};

/** The names a person or an agent gave the draft's steps and triggers. */
export const draftNames = (snap: SnapshotRecord): string[] => [...Object.values(snap.draftNodes ?? {}).map((n) => n.name), ...Object.values(snap.planTriggers ?? {})].filter((n) => n.trim());

/**
 * The text without the draft's own names, so that a step called "Send --now" or "Upgrade billing" never decides what the
 * refusal is about, and whether one was there. A one-word name counts only in quotes: "name" is also an argument.
 */
function withoutNames(text: string, names: string[]): { text: string; named: boolean } {
  let out = text;
  for (const name of [...new Set(names)].sort((a, b) => b.length - a.length)) {
    for (const [open, close] of [['"', '"'], ["'", "'"], ["`", "`"], ["\u201c", "\u201d"]]) out = out.replaceAll(`${open}${name}${close}`, "\u0000");
    if (/\s/.test(name)) out = out.replaceAll(name, "\u0000");
  }
  return { text: out.replaceAll("\u0000", "(a step)"), named: out.includes("\u0000") };
}

/**
 * `draft`: Clay names something in the draft. `unnamed`: it says the request isn't valid and nothing about what; only its
 * validation of the draft can tell. `argument`: it reads as if gw sent the command wrong. `access`: as if the plan, the
 * bill or a right is in the way, so it never goes to Build by itself, whatever the validation says.
 */
export interface Refused {
  about: "draft" | "unnamed" | "argument" | "access";
  reasons: string[];
}

/** What Clay's answer says about a publish it refused as invalid; null for every other failure. */
export function draftRefusal(r: { exitCode: number; stderr: string; denied?: string }, names: string[] = []): Refused | null {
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
  const said = [message, ...issues.map((i) => i.message)].map((x) => withoutNames(x, names));
  const reasons = issues.length ? issues.map((i) => oneLine(i.field ? `${i.message} (${i.field})` : i.message)) : [oneLine(message)];
  const sent = (field = "") => SENT.has(field.replace(/^(input|body|params)\./, "").replace(/[^a-z]/gi, "").toLowerCase());
  const about = said.some((x) => ABOUT_ACCESS.test(x.text)) ? "access" : said.some((x) => ABOUT_ARGUMENTS.test(x.text)) || issues.some((i) => sent(i.field)) ? "argument" : said.some((x) => x.named) || issues.some((i) => /^(nodes|edges|triggers)\b/.test(i.field ?? "")) ? "draft" : "unnamed";
  return { about, reasons };
}

/** Whether Build can fix it: Clay names something in the draft, or its validation of the draft fails too (`found`). */
export const draftAtFault = (r: Refused, found: string[] | null): boolean => r.about === "draft" || (r.about !== "access" && Boolean(found?.length));

/** What `gw reopen` has Build work from when only a person can say whether the draft is at fault. */
export const reopenForDraft = (play: PlayState): string => `gw reopen ${refString(play)} --gate B --comment "<what Build should change in the draft>"`;

/** The refused draft, for the play's record. */
export function refusedDraft(snap: SnapshotRecord, reasons: string[]): NonNullable<PlayState["publishRefused"]> {
  return {
    at: nowIso(), workflowId: snap.workflowId, snapshotId: snap.snapshotId, reasons,
    ...(snap.draftNodes ? { draftNodes: Object.fromEntries(Object.entries(snap.draftNodes).map(([id, n]) => [id, { name: n.name, hash: n.hash }])) } : {}),
    ...(snap.triggerSettings ? { triggers: triggerHashes(snap) } : {}),
  };
}

const triggerHashes = (snap: SnapshotRecord): Record<string, string> => Object.fromEntries(Object.entries(snap.triggerSettings ?? {}).map(([id, v]) => [id, sha256([canonical(v)])]));

/** In a line, what Build changed in the draft since the one Clay refused: the person is asked about it a second time. */
export function changedSinceRefused(refused: NonNullable<PlayState["publishRefused"]>, snap: SnapshotRecord): string {
  const was = refused.draftNodes;
  const now = snap.draftNodes;
  if (!was || !now) return "gw has no record to compare it with that draft, so look at the whole draft in Clay";
  const quoted = (names: string[]) => `${names.slice(0, 4).map((n) => `"${n.length > 60 ? `${n.slice(0, 59)}…` : n}"`).join(", ")}${names.length > 4 ? ` and ${names.length - 4} more` : ""}`;
  const parts: string[] = [];
  const changed = Object.keys(now).filter((id) => was[id] && (was[id].hash !== now[id]!.hash || was[id].name !== now[id]!.name)).map((id) => now[id]!.name);
  const added = Object.keys(now).filter((id) => !was[id]).map((id) => now[id]!.name);
  const removed = Object.keys(was).filter((id) => !now[id]).map((id) => was[id]!.name);
  if (changed.length) parts.push(`changed ${quoted(changed)}`);
  if (added.length) parts.push(`added ${quoted(added)}`);
  if (removed.length) parts.push(`removed ${quoted(removed)}`);
  if (refused.triggers && snap.triggerSettings && canonical(refused.triggers) !== canonical(triggerHashes(snap))) parts.push("changed the trigger settings");
  return parts.length ? `since that draft, Build ${parts.join(", ")}` : "no step or trigger differs from that draft";
}

/**
 * How long a publish without an answer may still land. A publish takes the draft as it is when Clay gets to it, so until
 * then Build must not have the draft: what it changes could go live unapproved. Longer than SETTLE_S, which only keeps
 * tests and edits apart, because this one can't be taken back.
 */
export const PUBLISH_SETTLE_S = 5 * 60;

/** Calls under this Gate B approval that may still turn the workflow on. */
export interface EarlierPublishes {
  /** Approval requests Clay held a publish on: one nobody decided publishes the moment somebody approves it. */
  held: string[];
  /** How long until a call without a clear answer has had PUBLISH_SETTLE_S to land. */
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
  return { held: [...new Set(held)], waitMs: Math.min(PUBLISH_SETTLE_S * 1000, Math.max(0, last + PUBLISH_SETTLE_S * 1000 - now)), running: inFlight.length > 0 };
}
