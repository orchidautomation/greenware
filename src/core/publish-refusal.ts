import { z } from "zod";
import type { Factory } from "./factory.ts";
import { nowIso, sha256 } from "./fsutil.ts";
import { canonical, isKeyed } from "./integrity.ts";
import { heldPublish, isPublishCall, type LedgerCall, type LedgerResolution, type LedgerStart, readLedger, resolveInterruptedCall, unanswered } from "./ledger.ts";
import { lostLines } from "./spent-record.ts";
import { refString } from "./play.ts";
import { hideClayText } from "./private-data.ts";
import { clayWordsAt, keepClayWords, reasonKey, reasonShown } from "./private-errors.ts";
import type { PlayState, SnapshotRecord } from "./schemas.ts";
import { shownSnapshot } from "./snapshot.ts";

/**
 * Whether Clay refused a publish because of the draft, which Build can fix, or for another reason, which only a retry
 * or a person can (ORCHID-770). Clay's help documents the wording for a function's group only (ABOUT_GROUP), so for a
 * workflow what neither names a step of the draft nor comes with a failed validation of it stays at Publish.
 */

/** What Clay found wrong with the draft when it refused to publish it: the steps it names and what is wrong with each, never its words (private-errors.ts). */
export interface DraftRefusal {
  reasons: string[];
  /** A keyed hash of its first reason, to know the same one again. */
  same?: string;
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
export const NO_ACCESS = "This looks like the Clay plan, billing, an account, a permission or Clay itself, not the draft";

/** How a stop says that nobody knows what became of an earlier publish (next.ts reads it). */
export const MAY_LAND = "so it may still go live";
const NO_ANSWER = `never got a clear answer from Clay, ${MAY_LAND}`;
const NOT_SEEN = `was recorded as happened, but Clay shows no version of it live, ${MAY_LAND}`;

/** How a stop starts when Clay answers a publish with a request that was decided before (next.ts reads it). */
export const ALREADY_DECIDED = "Clay holds this publish on approval";

/** How a stop says that Clay holds a publish nobody decided yet (next.ts reads it). */
export const UNDECIDED = "is undecided, and approving it would still publish this draft";

/** What gw itself sent with the call. A refusal of one of these is about the command, not the draft. */
const SENT = new Set(["workflowid", "name", "notes", "launchsequences", "nolaunchsequences", "nodegroupid", "groupid", "requestid", "approval"]);
const ABOUT_ARGUMENTS = /unknown (option|command)|required (option|argument)|argument (missing|is required|is invalid)|too many arguments|\b(workflowId|nodeGroupId|requestId)\b|--[a-z]/i;
/** The plan, the bill, an account, the login, a right somebody lacks, or Clay being down: no change of the draft helps. */
const ABOUT_ACCESS = new RegExp([
  String.raw`\byour (current )?(plan|subscription|tier|workspace|role)\b`,
  String.raw`\b(plan|subscription|tier)\b.{0,40}\b(include|allow|support|limit|upgrade)`,
  String.raw`\b(your|the|this|connected|connection|clay|auth|integration) accounts?\b`,
  String.raw`\baccounts?\b.{0,60}\b(expired|disconnected|suspended|disabled|limit|re-?connect|re-?authenticate|re-?authori[sz]e|not connected)`,
  String.raw`\b(packages?|seats?|licen[cs]es?)\b`,
  String.raw`\b(free|starter|explorer|launch|growth|pro|enterprise) (plan|tier)\b`,
  String.raw`\bre-?connect\b|\bre-?authenticate\b|\bexpired\b`,
  String.raw`\bupgrade\b|\bbilling\b|\bpayment\b|\binvoice\b|\btrial\b|\bquota\b|\b(out of|insufficient|enough) (credits|balance|funds)\b|\bpremium\b`,
  String.raw`\bpermission|\bpermitted\b|\bnot allowed to\b|\bunauthori[sz]ed\b|\bforbidden\b|\baccess (is )?denied\b|\bhave access\b|\bno access\b`,
  String.raw`\brate limit|\btoo many requests\b|\b(log|sign) ?in\b|\bapi key\b`,
  String.raw`\b(temporarily|currently) unavailable\b|\bservice (is )?unavailable\b|\btry again (later|in)\b`,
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

/** What Clay quotes of a step loses its keys first, also for the play's private file. */
const oneLine = (s: string) => hideClayText(s.replace(/\s+/g, " ").trim()).slice(0, 400);

/** Enough to fix a draft by; Clay can list one per step and input. */
const MAX_REASONS = 10;
export function capReasons(reasons: string[]): string[] {
  const all = [...new Set(reasons)];
  return all.length > MAX_REASONS ? [...all.slice(0, MAX_REASONS), `${all.length - MAX_REASONS} more reasons Clay gave are left out here`] : all;
}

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
  /** Clay's own words from `draftRefusal`; what is saved of them says only the steps and what is wrong (keptRefusal). */
  reasons: string[];
  same?: string;
}

/** What Clay said of a draft, put away in the play's private file, and what may be said of it everywhere else. */
export function keptReasons(f: Factory, play: PlayState, snap: SnapshotRecord | null, said: readonly string[], of = snap?.snapshotId ?? "the draft", names = snap ? draftNames(snap) : []): string[] {
  keepClayWords(f, play, of, said.map(oneLine));
  return [...new Set(said.map((x) => reasonShown(x, names)))];
}

/** The same for a refused publish. One that was saved before stays as it is. */
export const keptRefusal = (f: Factory, play: PlayState, snap: SnapshotRecord, r: Refused | null): Refused | null =>
  r && { ...r, reasons: keptReasons(f, play, snap, r.reasons), same: reasonKey(f.root, r.reasons[0]) };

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

/** What the play has of a refusal, as it may be said and saved: an earlier Greenware kept Clay's own words, which have no key beside them. */
export const savedReasons = (r: { reasons: string[]; same?: string }, names: readonly string[]): string[] =>
  r.same === undefined ? [...new Set(r.reasons.map((x) => reasonShown(x, names)))] : r.reasons;

/** What a line says of something Clay didn't do to the draft: of a refusal, the steps it names and what is wrong, with its words put away; of anything else (no answer, a login), Clay's message. */
export function clayFailure(f: Factory, play: PlayState, snap: SnapshotRecord, r: { exitCode: number; stderr: string; denied?: string }): string {
  const refused = keptRefusal(f, play, snap, draftRefusal(r, draftNames(snap)));
  return refused ? `${refused.reasons[0]} (${clayWordsAt(play)})` : errorMessage(r.stderr);
}

/** The message in Clay's error envelope, or the start of what it printed. */
export function errorMessage(stderr: string): string {
  try {
    return (JSON.parse(stderr.trim().split("\n").at(-1)!) as { error: { message: string } }).error.message;
  } catch {
    return stderr.trim().slice(0, 200);
  }
}

/** Whether Build can fix it: Clay names something in the draft, or its validation of the draft fails too (`found`). */
export const draftAtFault = (r: Refused, found: string[] | null): boolean => r.about === "draft" || (r.about !== "access" && Boolean(found?.length));

/** What `gw reopen` has Build work from when only a person can say whether the draft is at fault. */
export const reopenForDraft = (play: PlayState): string => `gw reopen ${refString(play)} --gate B --comment "<what Build should change in the draft>"`;

/** The refused draft, for the play's record. */
export function refusedDraft(snap: SnapshotRecord, reasons: string[], same?: string): NonNullable<PlayState["publishRefused"]> {
  return {
    at: nowIso(), workflowId: snap.workflowId, snapshotId: snap.snapshotId, reasons, ...(same ? { same } : {}),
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

export type PublishCall = LedgerCall | (LedgerStart & { resolution?: LedgerResolution });

/** A publish Clay held for approval: once somebody approves the request, Clay publishes. */
export interface HeldPublish {
  id: string;
  /** The calls to record an answer under, when the request was approved and nothing is live. */
  ask: PublishCall[];
  /** Every call on it is known not to have published: a person recorded that of each, or Clay refused what was approved. */
  settled: boolean;
  /** Clay refused what was approved: nothing of it can go live any more. */
  refused: boolean;
}

/** This play's publishes that may still put its workflow live. A publish takes the draft as it is when Clay gets to it. */
export interface EarlierPublishes {
  /** Another process is still sending one. */
  running: boolean;
  /** Calls without a known answer: only seeing the version live, or a person who looked in Clay, can settle one. */
  open: PublishCall[];
  held: HeldPublish[];
  /** How many publish calls the ledger holds: what Clay showed before the last of them says nothing about it. */
  count: number;
  /** The workflow they publish, undefined when none was sent. */
  workflowId?: string;
}

export function earlierPublishes(f: Factory, play: PlayState): EarlierPublishes {
  const ledger = readLedger(f, play.client, undefined, lostLines(f, play)); // one the ledger lost may land all the same
  // Under every approval, not only the last: one from an earlier Gate B can land late too.
  const mine = (c: { ts: string; play: string | null; stage: string; mode: string; args: string[] }) => isPublishCall(c) && c.play === refString(play) && c.mode === f.config.clay && c.ts >= play.createdAt;
  const sent = [...ledger.calls, ...ledger.interrupted, ...ledger.resolved].filter(mine).sort((a: PublishCall, b: PublishCall) => a.ts.localeCompare(b.ts)) as PublishCall[];
  const running = ledger.inFlight.filter(mine);
  const open = sent.filter(isOpen);
  const held = new Map<string, PublishCall[]>();
  for (const c of sent) {
    const request = "phase" in c ? undefined : heldPublish(c);
    const id = request ?? (c.args[0] === "approvals" ? c.args[2] : undefined);
    // A call Clay clearly refused runs nothing, so it says nothing about the request either.
    if (id && (isOpen(c) || c.resolution || request || refusedOnce(c))) held.set(id, [...(held.get(id) ?? []), c]);
  }
  return {
    count: sent.length + running.length,
    running: running.length > 0,
    open,
    // An answer settles the call it was given for, never a later call on the same request: Clay can hold a second
    // publish on the request it held the first on.
    held: [...held].map(([id, calls]) => {
      const waiting = calls.filter(isOpen);
      const last = calls.at(-1)!;
      return { id, ask: waiting.length ? waiting : [last], settled: !waiting.length && Boolean(last.resolution || refusedOnce(last)), refused: !waiting.length && refusedOnce(last) };
    }),
    workflowId: sent.length || running.length ? (shownSnapshot(f, play)?.workflowId ?? [...sent, ...running].filter((c) => c.args[0] === "workflows").at(-1)?.args[2]) : undefined,
  };
}

const refusedOnce = (c: PublishCall): boolean => "refused" in c && Boolean(c.refused);

/** Nobody knows what became of it. A person's word that it happened doesn't settle it either: this is only asked while Clay shows nothing live. */
export const isOpen = (c: PublishCall): boolean => (c.resolution ? c.resolution.outcome === "happened" && !c.resolution.seenLive : "phase" in c || unanswered(c));

/** What a stop says of the publishes in `ask`, and what a person does about them. */
export function openPublishes(play: PlayState, ask: PublishCall[], workflowId: string): { what: string; todo: string } {
  const at = (calls: PublishCall[]) => calls.map((c) => `${c.ts.slice(0, 10)} ${c.ts.slice(11, 16)} UTC`).join(" and ");
  const said = ask.filter((c) => c.resolution);
  const silent = ask.filter((c) => !c.resolution);
  const what = [silent.length && `A publish sent at ${at(silent)} ${NO_ANSWER}`, said.length && `A publish sent at ${at(said)} ${NOT_SEEN}`].filter(Boolean).join(". ");
  return { what, todo: `Look at ${workflowId} in Clay. If no version of it went live${ask.some((c) => c.args[0] === "workflows") ? " and no request to publish it waits there" : ""}, record that: ${ask.map((c) => notLiveCommand(play, c)).join(" and ")}` };
}

/** How the stop begins after gw was killed while it asked Clay to publish. */
export const CUT_OFF = "Greenware was cut off while it asked Clay to publish";

/** Where a person says that a publish never went live, once they have looked in Clay. */
export const notLiveCommand = (play: PlayState, c: PublishCall): string => `gw client resolve-call ${play.client} ${c.callId} did-not-happen`;

/**
 * gw read the version live that these calls were sent to publish, so nobody has to say what became of them. While the
 * play isn't finished (`only`), one of several is left for a person: which of them landed can't be told.
 */
export function settleSeenLive(f: Factory, play: PlayState, snapshotId: string, only = false): void {
  const open = earlierPublishes(f, play).open.filter((c) => !c.resolution && (only || !("exitCode" in c && c.exitCode === 0)));
  if (only && open.length !== 1) return;
  for (const c of open) resolveInterruptedCall(f, play.client, c.callId!, "happened", { by: "greenware", seenLive: true, note: `Greenware read snapshot ${snapshotId} live in Clay, which this call was sent to publish` });
}
