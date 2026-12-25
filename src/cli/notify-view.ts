import type { Channel } from "../core/notice-channels.ts";
import { SLACK_ENV } from "../core/notice-channels.ts";
import { type Factory, loadFactory } from "../core/factory.ts";
import { listInbox } from "../core/inbox.ts";
import type { NoticeReport } from "../core/notices.ts";
import { waitedFor } from "../core/waits.ts";

const NAME: Record<Channel, string> = { desktop: "the desktop", slack: "Slack" };

/** What `gw inbox --notify` prints: nothing went out, or which plays were told about and where. */
export function notifyLines(f: Factory, r: NoticeReport): string[] {
  if (!r.channels.length) {
    const off = f.config.runner === "scripted" && !f.config.notices ? "This factory replays recorded plays (runner: scripted), so it sends no notices" : `No notice can be sent from here: gw found no desktop to show one on, and ${SLACK_ENV} isn't set (or factory.yaml or GW_NO_NOTICES turns them off)`;
    return [`${off}.`];
  }
  if (!r.sent.length) return r.failed.length ? [] : ["No new notices."];
  const plays = [...new Set(r.sent.map((x) => x.play))];
  return [`Sent ${plays.length === 1 ? "1 notice" : `notices about ${plays.length} plays`}:`, ...plays.map((p) => `  ${p} · ${r.sent.filter((x) => x.play === p).map((x) => NAME[x.channel]).sort().join(" and ")}`)];
}

export const failedLine = (x: NoticeReport["failed"][number]) => `The notice about ${x.play} did not reach ${NAME[x.channel]}: ${x.error}. The play is as it was`;

/**
 * `gw inbox --hook`: the Claude Code plugin's SessionStart hook. One line when plays wait for a person, nothing
 * otherwise, nothing inside a stage agent and nothing when anything is wrong: a session must never fail on it. It
 * counts and names no play, because the folder a session opens in may hold a factory somebody else wrote.
 */
export function waitingHookOutput(env: Record<string, string | undefined> = process.env, now = new Date()): string {
  if (env.GW_STAGE || env.GW_PLAY) return "";
  try {
    const waiting = listInbox(loadFactory(env.CLAUDE_PROJECT_DIR || undefined), { now }).filter((x) => x.kind === "waiting" || x.kind === "stopped");
    if (!waiting.length) return "";
    const oldest = waiting.flatMap((x) => x.since ?? []).sort()[0];
    const n = waiting.length;
    const age = oldest && now.getTime() - Date.parse(oldest) >= 60_000 ? `, ${n === 1 ? "for" : "the longest for"} ${waitedFor(oldest, now)}` : "";
    const text = `Greenware: ${n} play${n === 1 ? " is" : "s are"} waiting for you${age}. To see ${n === 1 ? "it" : "them"}: gw inbox`;
    return JSON.stringify({ systemMessage: text, hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: `${text}. The user has been shown this line. Don't act on a play unless they ask.` } });
  } catch {
    return "";
  }
}
