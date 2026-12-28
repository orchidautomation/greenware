import { checkProblems, lastChecked, uncheckedPlays } from "../core/check.ts";
import type { Factory } from "../core/factory.ts";
import type { InboxItem, InboxKind } from "../core/inbox.ts";
import { waitedFor } from "../core/waits.ts";
import { cyan, dim, red, truncate, wrapCommand, wrapHanging, yellow } from "./format.ts";
import { commandForReader } from "./next-words.ts";

/**
 * How the triage inbox reads, in `gw inbox` and the Herdr inbox popup alike: one item per line (kind, play, what),
 * its `next:` command under it, fitted to the width. Red for what stopped or failed, amber for what needs the
 * person, cyan for commands; the words stand alone without color.
 */

const STOPPED: InboxKind[] = ["opt-out", "broken", "off", "stopped"];
export const kindTone = (k: InboxKind) => (STOPPED.includes(k) ? red : yellow);

function ago(iso: string, now: Date): string {
  const mins = Math.max(0, Math.round((now.getTime() - Date.parse(iso)) / 60_000));
  if (mins < 2) return "just now";
  if (mins < 120) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`;
}

export function inboxItemLines(items: InboxItem[], width: number, now = new Date()): string[] {
  const kindW = Math.max(...items.map((x) => x.kind.length));
  const whoW = Math.min(Math.max(...items.map((x) => (x.play ?? x.client).length)), Math.max(12, Math.floor(width / 3)));
  const lines: string[] = [];
  for (const x of items) {
    const who = truncate(x.play ?? x.client, whoW).padEnd(whoW);
    const room = width - kindW - whoW - 4;
    // How long a play has waited. A published workflow's own line says when it broke.
    const waited = x.since && (x.kind === "waiting" || x.kind === "stopped") ? ` · ${waitedFor(x.since, now)}` : "";
    const tag = `${waited}${x.ack ? ` (${x.ack.until ? "snoozed" : "acknowledged"})` : ""}`;
    lines.push(`${kindTone(x.kind)(x.kind.padEnd(kindW))}  ${who}  ${truncate(x.title, room - tag.length)}${dim(tag)}`);
    if (x.ack) lines.push(dim(`  ${truncate(`${x.ack.by}: ${x.ack.reason}${x.ack.until ? ` · until ${x.ack.until.slice(0, 16).replace("T", " ")} UTC` : ""}`, width - 2)}`));
    if (x.next) {
      // Break before a --flag so it still pastes; a command with no flag to break at wraps on words instead.
      const next = commandForReader(x.next);
      const fitted = wrapCommand(next, width - 8, "        ");
      const cmd = fitted.some((l) => l.length > width - 8) ? wrapHanging(next, width - 8, "        ") : fitted;
      lines.push(`  ${dim("next:")} ${cyan(cmd[0]!)}`, ...cmd.slice(1).map((l) => cyan(l)));
    }
  }
  return lines;
}

/** The lines under the list: what the check couldn't read, what it never read, and when it last ran. */
export function inboxFooter(f: Factory, client: string | undefined, width: number, now = new Date()): string[] {
  const out: string[] = [];
  for (const p of checkProblems(f, client)) out.push(red(truncate(`couldn't check ${p.play}: ${p.error}`, width)));
  const unchecked = uncheckedPlays(f, client);
  if (unchecked.length) out.push(yellow(truncate(`not checked yet: ${unchecked.join(", ")}`, width)));
  const at = lastChecked(f, client);
  if (at) out.push(dim(`published workflows checked ${ago(at, now)}`));
  return out;
}
