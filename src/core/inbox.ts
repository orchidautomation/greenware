/**
 * The triage inbox (ORCHID-280): one list, across every client and play, of what needs a person and why,
 * worst first, each item with the exact next command.
 *
 * This file is the shared contract for three parallel lanes:
 * - the inbox lane adds the post-publish kinds (broken, off, drift, spend, quiet) from a read-only background
 *   check, plus acknowledge/snooze, behind listInbox();
 * - the briefs lane contributes "stale" items (briefs.ts: staleBriefs);
 * - the Herdr chrome lane reads listInbox()/inboxLine() for the tab-bar counter, toasts and sidebar.
 * Keep InboxItem's fields stable: add optional fields only.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gateBNeeds, liveValuesNeed } from "./owed.ts";
import { uncheckedValues } from "./setup.ts";
import { damageFrom, gateReplan, type PlayDamage, replanSummary, requireFiles } from "./gate-replan.ts";
import { staleBriefs } from "./briefs.ts";
import { checkedItems } from "./check.ts";
import type { Factory } from "./factory.ts";
import { requireReadable } from "./fsutil.ts";
import { type Ack, activeAck, loadAcks } from "./inbox-acks.ts";
import { cutShort, inspectRun, leasePath, type RunInspection, unreadLease, unrun } from "./lease.ts";
import { liveItems } from "./opt-outs.ts";
import { heldFor, heldPlay, inOnePass, isHeld, waysOn } from "./hold.ts";
import { ledgerPath } from "./ledger.ts";
import { nextStep, pausedStep, publishFirst, publishNeeds, showFirst } from "./next.ts";
import { standingPause } from "./pause-record.ts";
import { stageDef } from "./pipeline.ts";
import { knownSilent, silentTitle, stopCommand } from "./silent.ts";
import { listPlaysWithProblems, playDir, refString } from "./play.ts";
import { loadQuestions, openQuestions } from "./questions.ts";
import type { PlayState } from "./schemas.ts";
import { waitOf } from "./waits.ts";
import { keptDraftShort } from "./kept-draft.ts";
import { readSnapshot } from "./snapshot.ts";

/** Worst first: the order the inbox lists kinds in. */
export const INBOX_KINDS = ["opt-out", "broken", "off", "drift", "spend", "overlap", "quiet", "stopped", "waiting", "stale"] as const;
export type InboxKind = (typeof INBOX_KINDS)[number];
/** What the inbox says about a play that is live, as opposed to one on its way there. */
export const LIVE_KINDS: ReadonlySet<InboxKind> = new Set(["opt-out", "broken", "off", "drift", "spend", "overlap", "quiet"]);

export interface InboxItem {
  /** Stable id for acknowledge/snooze: `<kind>:<client>/<play>[:<detail key>]`. */
  key: string;
  kind: InboxKind;
  client: string;
  /** The play, when the item is about one (`client/play`). */
  play?: string;
  /** One plain line: what's wrong or what's waiting ("Gate A: review the plan and its cost"). */
  title: string;
  /** The exact command to run next, when there is one. */
  next?: string;
  /** When the condition started (ISO), when known. */
  since?: string;
  /**
   * What an acknowledgement is tied to (a run id, a snapshot id, a spend band). When it changes, an acknowledged
   * item comes back. Absent: the title is the facts.
   */
  facts?: string;
  /** A second plain line for a person (what to check, what the numbers were), when there is one. */
  detail?: string;
  /** Set when a file of the play or its client can't be read. Never hidden by an acknowledgement: nobody can see what the play needs. */
  damaged?: true;
  /** On `off` and `opt-out`: nothing could start the play when Clay was last read. An opt-out like that is listed, but no notice is sent for it. */
  stopped?: true;
  /** Set on items listed with `includeHidden`: the acknowledgement or snooze hiding it. */
  ack?: Ack;
}

/** What stops gw from showing this play (its own files, or its client's), or null when it reads whole. */
export function playDamage(f: Factory, play: PlayState): PlayDamage | null {
  try {
    requireFiles(f, play);
    // What its credits on the board come from, so `gw doctor` finds every play the board leaves out. Not read here: every
    // list asks this of every play.
    requireReadable(join(playDir(f, play), "plan.md"));
    requireReadable(ledgerPath(f, play.client));
    // Every review shows the answers Clarify assumed. An agent or a person wrote them, so no stage writes them again.
    if (play.status === "gate") loadQuestions(f, play);
    // Every refresh of the board asks this of every play, so it starts no `ps`.
    nextStep(f, play, play.status === "running" ? inspectRun(f, play, { ps: false }) : undefined);
    return null;
  } catch (e) {
    return damageFrom(f, play, e);
  }
}

/** Every damaged play: a state.json that can't be read, then plays another unreadable file stops. */
export function damagedPlays(f: Factory, client?: string): PlayDamage[] {
  const { plays, problems } = listPlaysWithProblems(f, client);
  return [...problems.map((p) => damageFrom(f, p.ref, p.message, p.path)), ...inOnePass(f, () => plays.flatMap((p) => playDamage(f, p) ?? []))];
}

function damagedItem(d: PlayDamage): InboxItem {
  return { key: `stopped:${d.ref}:damaged`, kind: "stopped", client: d.client, play: d.ref, title: `damaged, can't be read: ${d.problem}`, next: "gw doctor", damaged: true };
}

/** Values the person gave that nobody has looked for in the draft yet. */
const unchecked = (f: Factory, play: PlayState): string => {
  const names = uncheckedValues(f, play).filter((x) => !x.why).map((x) => x.name);
  return names.length ? `; not checked yet: whether the draft holds ${names.join(", ")}` : "";
};

/** Items from plays that haven't finished: questions, gates and suppression lists waiting on a person, and stopped plays. */
export function playItems(f: Factory, play: PlayState): InboxItem[] {
  const items = unfinishedItems(f, play);
  return items.length ? items.map((x) => ({ ...x, since: waitOf(f, play).since })) : [];
}

function pausedBeforePublished(f: Factory, play: PlayState): boolean {
  try {
    const { publishedAt } = JSON.parse(readFileSync(join(playDir(f, play), "published.json"), "utf8")) as { publishedAt?: string };
    return (standingPause(f, play)?.pausedAt ?? "~") < (publishedAt ?? "");
  } catch {
    return false; // An unreadable one is said by gw check, and by the play's own next step.
  }
}

function unfinishedItems(f: Factory, play: PlayState): InboxItem[] {
  const ref = refString(play);
  const base = { client: play.client, play: ref };
  const step = showFirst(nextStep(f, play));
  // One command fits here: a choice between two is made in gw show, which names each case.
  const next = step.when ? `gw show ${ref}` : (step.command ?? undefined);
  const title = stageDef(play.stage).title;
  /** A process has it and was found not to answer (silent.ts), one whose lock file can't be read included. */
  const silentItem = (run: RunInspection): InboxItem[] => {
    const lease = run.state === "live" ? run.lease : run.lease ? null : unreadLease(leasePath(f, play));
    const stop = lease && stopCommand({ ref: play, lease });
    return lease && knownSilent(f, play, lease) ? [{ ...base, key: `stopped:${ref}:silent`, kind: "stopped", title: `${title}: ${silentTitle(lease)}`, facts: `${lease.runId}:${lease.heartbeatAt}`, ...(stop ? { next: stop } : {}) }] : [];
  };
  switch (play.status) {
    case "waiting_human": {
      if (isHeld(play)) {
        const held = heldPlay(f, play);
        return [{ ...base, key: `waiting:${ref}`, kind: "waiting", title: held.cutShort ? heldFor(held, play) : (play.statusMessage ?? "which client is it for?"), next: `gw show ${ref}`, detail: waysOn(held) }];
      }
      const open = openQuestions(loadQuestions(f, play)).length;
      const what = play.stage === "plan" ? (play.statusMessage ?? "a suppression list is needed") : `${open} question${open === 1 ? "" : "s"} waiting`;
      return [{ ...base, key: `waiting:${ref}`, kind: "waiting", title: `${title}: ${what}`, next }];
    }
    case "gate":
    {
      // A gate its approval would refuse (ORCHID-565) says so, so nobody reviews what only a replan can fix.
      const replan = gateReplan(f, play);
      const { gate } = stageDef(play.stage);
      const title = replan ? `Gate ${replan.gate}: ${replanSummary(replan)}` : `Gate ${stageDef(play.stage).gate}: ${step.action === "login" ? "sign in to Clay again, then review and decide" : gateBNeeds(f, play)?.short ?? "review and decide"}${gate === "B" ? unchecked(f, play) : ""}`;
      const kept = play.stage === "gate_b" ? keptDraftShort(readSnapshot(f, play).snap?.keptDraft) : null;
      return [{ ...base, key: `waiting:${ref}`, kind: "waiting", title: kept ? `${title}: ${kept}` : title, next, ...(replan ? { detail: `fails today's checks: ${replan.checks[0]}${replan.checks.length > 1 ? ` (and ${replan.checks.length - 1} more: gw show ${ref})` : ""}` } : {}) }];
    }
    case "manual":
    case "blocked": {
      const first = publishFirst(f, play);
      return [{ ...base, key: `stopped:${ref}`, kind: "stopped", title: `${title} stopped: ${play.statusMessage ?? play.status}`, next, ...(first ? { detail: first.why } : {}) }];
    }
    case "running": {
      // The process running it died: nothing moves until someone retries it.
      const run = inspectRun(f, play);
      const silent = silentItem(run);
      if (silent.length || run.state === "live") return silent;
      return run.state === "stale" ? [{ ...base, key: `stopped:${ref}`, kind: "stopped", title: `${title} stopped partway: ${run.reason}`, next }] : [];
    }
    case "ready": {
      const run = inspectRun(f, play);
      const silent = silentItem(run);
      if (silent.length || run.state === "live") return silent;
      // An upgrade can find an approved play that only a person gets further, before it has run and said so.
      const needs = publishNeeds(f, play);
      if (needs) return [{ ...base, key: `waiting:${ref}`, kind: "waiting", title: `${title}: ${needs}`, next }];
      return cutShort(f, play, run) ? [{ ...base, key: `stopped:${ref}`, kind: "stopped", title: `${title} was interrupted, and nothing is running it`, next }] : unrun(f, play) ? [{ ...base, key: `stopped:${ref}`, kind: "stopped", title: `${title} hasn't started, and nothing is running it`, next }] : [];
    }
    case "done": {
      const need = liveValuesNeed(f, play);
      const values: InboxItem[] = need ? [{ ...base, key: `waiting:${ref}:values`, kind: "waiting", title: `published: ${need.problem}`, next: need.command }] : [];
      // Whoever pauses a finished play knows it. One paused on its way there was still being put right.
      const paused = pausedStep(f, play);
      if (!paused || !pausedBeforePublished(f, play)) return values;
      if (paused.action === "check") return [{ ...base, key: `drift:${ref}:half-paused`, kind: "drift", title: paused.reason, facts: "half-paused", next }, ...values];
      return paused.action === "resume" ? [{ ...base, key: `off:${ref}:paused`, kind: "off", title: "published, and still paused: nothing starts it until you resume it", facts: "paused", stopped: true, next }, ...values] : values;
    }
    default:
      return [];
  }
}

/** Published plays whose role briefs are out of date (briefs.ts decides; empty until the briefs lane lands). */
export function staleItems(f: Factory, play: PlayState): InboxItem[] {
  if (play.status !== "done") return [];
  const stale = staleBriefs(f, play);
  if (!stale.length) return [];
  const ref = refString(play);
  const changed = [...new Set(stale.flatMap((s) => s.changed))];
  const what = { publishedSnapshotId: "the published workflow", standardsVersion: "the client's standards", decisionsVersion: "the client's decisions", planHash: "the plan" };
  return [{
    key: `stale:${ref}`, kind: "stale", client: play.client, play: ref,
    title: `briefs out of date (${stale.map((s) => s.role).join(", ")}): ${changed.map((c) => what[c]).join(", ")} changed`,
    facts: stale.map((s) => `${s.role}:${[...s.changed].sort().join("+")}`).sort().join(","),
    next: `gw brief ${ref} --refresh`,
  }];
}

/**
 * Every item, worst first, then oldest first: plays waiting on a person or stopped, what the last `gw check` found
 * wrong with published workflows (cached, so no Clay call), live plays that hold an old opt-out list, and stale briefs. Acknowledged and snoozed items are
 * left out unless `includeHidden`, which lists them with their `ack`. A damaged play is always listed, as one
 * item in place of what it would have said, and never keeps another play's items from the list.
 */
export function listInbox(f: Factory, opts: { client?: string; includeHidden?: boolean; now?: Date } = {}): InboxItem[] {
  const { plays, problems } = listPlaysWithProblems(f, opts.client);
  const fromPlays = inOnePass(f, () => plays.flatMap((p) => {
    const damage = playDamage(f, p);
    if (damage) return [damagedItem(damage)];
    try {
      return [...playItems(f, p), ...staleItems(f, p)];
    } catch (e) {
      return [damagedItem(damageFrom(f, p, e))];
    }
  }));
  const all = [...problems.map((p) => damagedItem(damageFrom(f, p.ref, p.message, p.path))), ...fromPlays, ...liveItems(f, opts.client)];
  const acks = new Map<string, Record<string, Ack>>();
  const ackOf = (x: InboxItem) => {
    if (!acks.has(x.client)) acks.set(x.client, loadAcks(f, x.client));
    return activeAck(acks.get(x.client)!, x, opts.now);
  };
  const items = all.flatMap((x) => {
    const ack = x.damaged ? null : ackOf(x);
    if (!ack) return [x];
    return opts.includeHidden ? [{ ...x, ack }] : [];
  });
  const rank = (k: InboxKind) => INBOX_KINDS.indexOf(k);
  return items.sort((a, b) => rank(a.kind) - rank(b.kind) || (a.since ?? "").localeCompare(b.since ?? ""));
}

/** One short line for Herdr's tab bar: "gw: 1 broken · 2 waiting", or "" when nothing needs anyone. */
export function inboxLine(items: InboxItem[]): string {
  if (!items.length) return "";
  const counts = INBOX_KINDS.map((k) => [k, items.filter((x) => x.kind === k).length] as const).filter(([, n]) => n > 0);
  return `gw: ${counts.map(([k, n]) => `${n} ${k}`).join(" · ")}`;
}
