import { z } from "zod";
import type { Factory } from "./factory.ts";
import { nowIso, sha256 } from "./fsutil.ts";
import { canonical, isKeyed } from "./integrity.ts";
import { isPublishCall, type LedgerCall, readLedger, type ResolvedCall, resolveInterruptedCall, unanswered } from "./ledger.ts";
import { refString } from "./play.ts";
import { hideClayText } from "./private-data.ts";
import type { PlayState, SnapshotRecord } from "./schemas.ts";

/**
 * Whether Clay refused a publish because of the draft, which Build can fix, or for another reason, which only a retry
 * or a person can (ORCHID-770). Clay's help documents the wording for a function's group only (ABOUT_GROUP), so for a
 * workflow what neither names a step of the draft nor comes with a failed validation of it stays at Publish.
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

/** How a stop says that the Clay plan, the bill, an account or a right is in the way (next.ts reads it). */
export const NO_ACCESS = "This is about the Clay plan, billing, an account or a permission, not the draft";

/** How a stop says that an earlier publish still has no known answer (next.ts reads it). */
export const NO_ANSWER = "never got a clear answer from Clay, so it may still go live";

/** How a stop says that Clay holds a publish nobody decided yet (next.ts reads it). */
export const UNDECIDED = "is undecided, and approving it would still publish this draft";

/** What gw itself sent with the call. A refusal of one of these is about the command, not the draft. */
const SENT = new Set(["workflowid", "name", "notes", "launchsequences", "nolaunchsequences", "nodegroupid", "groupid", "requestid", "approval"]);
const ABOUT_ARGUMENTS = /unknown (option|command)|required (option|argument)|argument (missing|is required|is invalid)|too many arguments|\b(workflowId|nodeGroupId|requestId)\b|--[a-z]/i;
/** The plan, the bill, an account, the login or a right somebody lacks: no change of the draft helps. */
const ABOUT_ACCESS = new RegExp([
  String.raw`\byour (current )?(plan|subscription|tier|workspace|role)\b`,
  String.raw`\b(plan|subscription|tier)\b.{0,40}\b(include|allow|support|limit|upgrade)`,
  String.raw`\b(your|the|this|connected|connection|clay|auth|integration) accounts?\b`,
  String.raw`\baccounts?\b.{0,60}\b(expired|disconnected|suspended|disabled|limit|re-?connect|re-?authenticate|re-?authori[sz]e|not connected)`,
  String.raw`\b(packages?|seats?|licen[cs]es?)\b`,
  String.raw`\b(free|starter|explorer|launch|growth|pro|enterprise) (plan|tier)\b`,
  String.raw`\bre-?connect\b|\bre-?authenticate\b|\bexpired\b`,
  String.raw`\bupgrade\b|\bbilling\b|\bpayment\b|\binvoice\b|\btrial\b|\bquota\b|\b(out of|insufficient|enough) credits\b`,
  String.raw`\bpermission|\bpermitted\b|\bnot allowed to\b|\bunauthori[sz]ed\b|\bforbidden\b|\baccess (is )?denied\b|\bhave access\b|\bno access\b`,
  String.raw`\brate limit|\btoo many requests\b|\b(log|sign) ?in\b|\bapi key\b`,
].join("|"), "i");
/** What Clay's help says of a group it won't convert into a function: its members have validation errors, or aren't one connected component. */
const ABOUT_GROUP = /\bvalidation errors?\b|\bconnected component\b/i;

const Refusal = z.object({
  error: z.object({
    code: z.literal("validation_error"),
    message: z.string().trim().min(1),
    details: z.object({ issues: z.array(z.object({ field: z.string().optional(), message: z.string() })).optional() }).nullish(),
  }),
});

/** The play keeps Clay's reasons in committed files and Build reads them, so what Clay quotes of a step loses its keys first. */
const oneLine = (s: string) => hideClayText(s.replace(/\s+/g, " ").trim()).slice(0, 400);

/** Enough to fix a draft by; Clay can list one per step and input. */
const MAX_REASONS = 10;
export function capReasons(reasons: string[]): string[] {
  // What validation found comes in here as Clay said it.
  const all = [...new Set(reasons.map(hideClayText))];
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
 * The text without the draft's own names, so that a step called "Send --now" never decides what the refusal is about,
 * and whether one was there. A one-word name counts only in quotes: "name" is also an argument. `quoted` has only the
 * names in quotes taken out: a step can be called "Your plan", and what Clay says of the plan must still be read.
 */
function withoutNames(text: string, names: string[]): { text: string; quoted: string; named: boolean } {
  let out = text;
  let quoted = text;
  for (const name of [...new Set(names)].sort((a, b) => b.length - a.length)) {
    for (const [open, close] of [['"', '"'], ["'", "'"], ["`", "`"], ["\u201c", "\u201d"]]) {
      out = out.replaceAll(`${open}${name}${close}`, "\u0000");
      quoted = quoted.replaceAll(`${open}${name}${close}`, "(a step)");
    }
    if (/\s/.test(name)) out = out.replaceAll(name, "\u0000");
  }
  return { text: out.replaceAll("\u0000", "(a step)"), quoted, named: out.includes("\u0000") };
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
  const about = said.some((x) => ABOUT_ACCESS.test(x.quoted)) ? "access" : said.some((x) => ABOUT_ARGUMENTS.test(x.text)) || issues.some((i) => sent(i.field)) ? "argument" : said.some((x) => x.named || ABOUT_GROUP.test(x.text)) || issues.some((i) => /^(nodes|edges|triggers)\b/.test(i.field ?? "")) ? "draft" : "unnamed";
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

/** On the keyed hashes, because `triggerSettings` hides private values: a changed one is a change too. */
const triggerHashes = (snap: SnapshotRecord): Record<string, string> =>
  Object.fromEntries(Object.entries(snap.triggerSettings ?? {}).map(([id, v]) => [id, sha256([canonical(snap.triggerHashes?.[id] ?? v)])]));

/** In a line, what Build changed in the draft since the one Clay refused: the person is asked about it a second time. */
export function changedSinceRefused(refused: NonNullable<PlayState["publishRefused"]>, snap: SnapshotRecord): string {
  const was = refused.draftNodes;
  const now = snap.draftNodes;
  // An older gw recorded steps by plain hashes: they never equal today's keyed ones, and a step nobody touched isn't a change.
  const sameKind = was && now && Object.values(was).every((n) => isKeyed(n.hash)) === Object.values(now).every((n) => isKeyed(n.hash));
  if (!was || !now || !sameKind) return "there is no record to compare it with that draft, so look at the whole draft in Clay";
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

type PublishCall = LedgerCall | ResolvedCall | ReturnType<typeof readLedger>["interrupted"][number];

/** A publish Clay held for approval: once somebody approves the request, Clay publishes. */
export interface HeldPublish {
  id: string;
  /** The call to record an answer under, when the request was approved and nothing is live. */
  call: PublishCall;
  /** A person recorded what became of it, or Clay refused what was approved. */
  settled: boolean;
}

/** This play's publishes that may still put its workflow live. A publish takes the draft as it is when Clay gets to it. */
export interface EarlierPublishes {
  /** Another process is still sending one. */
  running: boolean;
  /** Calls without a known answer: only seeing the version live, or a person who looked in Clay, can settle one. */
  open: PublishCall[];
  held: HeldPublish[];
  /** A person recorded that one went through. */
  happened: boolean;
  /** When the last one was sent, "" when there was none. */
  last: string;
}

export function earlierPublishes(f: Factory, play: PlayState): EarlierPublishes {
  const ledger = readLedger(f, play.client);
  // Under every approval, not only the last: one from an earlier Gate B can land late too.
  const mine = (c: { ts: string; play: string | null; stage: string; mode: string; args: string[] }) => isPublishCall(c) && c.play === refString(play) && c.mode === f.config.clay && c.ts >= play.createdAt;
  const sent: PublishCall[] = [...ledger.calls, ...ledger.interrupted, ...ledger.resolved].filter(mine);
  const running = ledger.inFlight.filter(mine);
  const open: PublishCall[] = [];
  const held = new Map<string, HeldPublish>();
  for (const c of sent) {
    const answer = "resolution" in c ? c.resolution : undefined;
    const isOpen = !answer && ("phase" in c || unanswered(c));
    if (isOpen) open.push(c);
    const id = "phase" in c || !c.heldPublish ? (c.args[0] === "approvals" ? c.args[2] : undefined) : c.heldPublish;
    if (!id) continue;
    const prior = held.get(id);
    held.set(id, { id, call: isOpen || !prior ? c : prior.call, settled: Boolean(prior?.settled || answer || ("refused" in c && c.refused)) });
  }
  return { running: running.length > 0, open, held: [...held.values()], happened: sent.some((c) => "resolution" in c && c.resolution?.outcome === "happened"), last: [...sent, ...running].map((c) => c.ts).sort().at(-1) ?? "" };
}

/** Where a person says that a publish never went live, once they have looked in Clay. */
export const notLiveCommand = (play: PlayState, c: PublishCall): string => `gw client resolve-call ${play.client} ${c.callId} did-not-happen`;

/**
 * gw read the version live that these calls were sent to publish, so nobody has to say what became of them. While the
 * play isn't finished (`only`), one of several is left for a person: which of them landed can't be told.
 */
export function settleSeenLive(f: Factory, play: PlayState, snapshotId: string, only = false): void {
  const open = earlierPublishes(f, play).open.filter((c) => only || !("exitCode" in c && c.exitCode === 0));
  if (only && open.length !== 1) return;
  for (const c of open) resolveInterruptedCall(f, play.client, c.callId!, "happened", { by: "greenware", note: `Greenware read snapshot ${snapshotId} live in Clay, which this call was sent to publish` });
}
