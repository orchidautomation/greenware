import type { Factory } from "./factory.ts";
import { nowIso } from "./fsutil.ts";
import { earlierPublishes, notLiveCommand, openPublishes, UNDECIDED } from "./publish-refusal.ts";
import type { PlayState } from "./schemas.ts";
import { approvedToGoLive } from "./way-on.ts";

/**
 * Whether a person has to look in Clay before this play publishes (ORCHID-744). It is the only place that says so, and it
 * goes by records alone: which publishes the ledger holds, and what Clay showed after the last of them (`publishSeen`).
 * No stop's words are read, so no new way of stopping can lose the question.
 */

/** What an earlier publish of a play may still do, or already did. */
export interface EarlierPublish {
  /** What Clay holds and what the person does about it, in sentences without the last period. */
  why: string;
  /** The names in Clay and the ledger `why` is about: a text that holds them all says it already. */
  about: string[];
  /** The command that records that a publish didn't happen, where that is the first thing to say. */
  record: string | null;
  /** Clay may hold a request that a retry approves. */
  undecided: boolean;
  /** All there is to it: the version Gate B approved is live, and a retry records it. */
  approvedLive: boolean;
}

/** Null: nothing earlier. Otherwise something is open or live, or gw can't tell, because Clay wasn't read since the last publish. */
export function earlierPublish(f: Factory, play: PlayState): EarlierPublish | null {
  if (play.stage !== "publish" || play.deliverable !== "workflow") return null;
  const { running, open, held, count, ...sent } = earlierPublishes(f, play);
  const seen = play.publishSeen;
  if (!count || (seen?.gone && seen.sent === count)) return null;
  const workflowId = sent.workflowId ?? "the workflow";
  const requests = seen?.requests ?? {};
  const waiting = held.filter((h) => (requests[h.id] ? ["undecided", "unread"].includes(requests[h.id]!) : !h.refused));
  const approved = held.filter((h) => requests[h.id] === "approved" && !h.settled);
  const calls = [...new Set([...open.filter((c) => c.args[0] !== "approvals"), ...approved.flatMap((h) => h.ask)])];
  const said = calls.length ? openPublishes(play, calls, workflowId) : null;
  const current = seen !== undefined && seen.sent === count;
  const shown: [string, string][] = [];
  const goes = !current || seen?.live ? approvedToGoLive(f, play) : null;
  // The snapshot alone doesn't say it: another schedule can be live on it, and that stop has it paused.
  const approvedLive = seen?.approvedLive === true && seen.live !== null && seen.live === goes;
  if (!current) shown.push([workflowId, `Greenware hasn't seen in Clay what became of an earlier publish of this play, so a version may be live. Look at ${workflowId} in Clay${goes ? `. If the version live there is snapshot ${goes}, the one Gate B approved, leave it: gw retry checks its settings and records it. Unpublish only another one, if it shouldn't run` : ", and unpublish a version that shouldn't run"}`]);
  if (seen?.live) shown.push([seen.live, approvedLive ? `Clay shows ${workflowId} live at snapshot ${seen.live}, the version Gate B approved, and gw hasn't recorded it yet` : `Clay shows ${workflowId} live at snapshot ${seen.live}, and this play has no record of that. Unpublish it there if it shouldn't run`]);
  if (running) shown.push(["Another gw process", "Another gw process is still publishing it. Wait until that has ended"]);
  for (const h of waiting) shown.push([h.id, `${requests[h.id] === "undecided" ? `Clay approval ${h.id} ${UNDECIDED}` : `Clay held a publish of this draft for approval ${h.id}, and gw doesn't know that it was denied`}. Deny ${h.id} in Clay`]);
  if (!shown.length && !said) return null;
  return {
    why: [...shown.map(([, text]) => text), ...(said ? [`${said.what}. ${said.todo}`] : [])].join(". "),
    about: [...shown.map(([about]) => about), ...calls.map((c) => c.callId ?? c.ts)],
    // With a version live or a request held, that a call did not happen isn't the first thing to say.
    record: !shown.length && calls[0] ? notLiveCommand(play, calls[0]) : null,
    undecided: waiting.length > 0,
    approvedLive: approvedLive && shown.length === 1 && !said,
  };
}

/** How long a person's word to publish stands for the run it starts. One that began nothing by then died on the way. */
const GO_MS = 5 * 60_000;

/** The person says go: `gw retry`, `r` on the board, or Gate B's approval. The next run of Publish uses it up. */
export const saysGo = (play: PlayState): Pick<PlayState, "publishGo"> => (play.stage === "publish" ? { publishGo: nowIso() } : {});

/** Whether a person started what runs now. By the machine's clock, as it was written. */
export const personSaidGo = (play: PlayState, now = Date.now()): boolean => play.publishGo !== undefined && Math.abs(now - Date.parse(play.publishGo)) < GO_MS;
