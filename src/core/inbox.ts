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
import type { Factory } from "./factory.ts";
import { nextStep } from "./next.ts";
import { stageDef } from "./pipeline.ts";
import { listPlays, refString } from "./play.ts";
import { loadQuestions, openQuestions } from "./questions.ts";
import type { PlayState } from "./schemas.ts";

/** Worst first: the order the inbox lists kinds in. */
export const INBOX_KINDS = ["broken", "off", "drift", "spend", "quiet", "stopped", "waiting", "stale"] as const;
export type InboxKind = (typeof INBOX_KINDS)[number];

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
}

/** Items from plays that haven't finished: questions, gates and suppression lists waiting on a person, and stopped plays. */
export function playItems(f: Factory, play: PlayState): InboxItem[] {
  const ref = refString(play);
  const base = { client: play.client, play: ref, since: play.updatedAt };
  const next = nextStep(f, play).command ?? undefined;
  const title = stageDef(play.stage).title;
  switch (play.status) {
    case "waiting_human": {
      const open = openQuestions(loadQuestions(f, play)).length;
      const what = play.stage === "plan" ? (play.statusMessage ?? "a suppression list is needed") : `${open} question${open === 1 ? "" : "s"} waiting`;
      return [{ ...base, key: `waiting:${ref}`, kind: "waiting", title: `${title}: ${what}`, next }];
    }
    case "gate":
      return [{ ...base, key: `waiting:${ref}`, kind: "waiting", title: `Gate ${stageDef(play.stage).gate}: review and decide`, next }];
    case "manual":
    case "blocked":
      return [{ ...base, key: `stopped:${ref}`, kind: "stopped", title: `${title} stopped: ${play.statusMessage ?? play.status}`, next }];
    default:
      return [];
  }
}

/** Every item, worst first, then oldest first. The inbox lane adds post-publish kinds and drops acknowledged items here. */
export function listInbox(f: Factory, opts: { client?: string } = {}): InboxItem[] {
  const items = listPlays(f, opts.client).flatMap((p) => playItems(f, p));
  const rank = (k: InboxKind) => INBOX_KINDS.indexOf(k);
  return items.sort((a, b) => rank(a.kind) - rank(b.kind) || (a.since ?? "").localeCompare(b.since ?? ""));
}

/** One short line for Herdr's tab bar: "gw: 1 broken · 2 waiting", or "" when nothing needs anyone. */
export function inboxLine(items: InboxItem[]): string {
  if (!items.length) return "";
  const counts = INBOX_KINDS.map((k) => [k, items.filter((x) => x.kind === k).length] as const).filter(([, n]) => n > 0);
  return `gw: ${counts.map(([k, n]) => `${n} ${k}`).join(" · ")}`;
}
