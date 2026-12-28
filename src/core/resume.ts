import type { Factory } from "./factory.ts";
import { hostName, inspectRun } from "./lease.ts";
import { isHeld } from "./hold.ts";
import { earlierPublish } from "./earlier-publish.ts";
import { goesOnUnasked } from "./pick-up.ts";
import { stageDef } from "./pipeline.ts";
import { listPlaysWithProblems, type PlayRef, refString } from "./play.ts";
import type { PlayState } from "./schemas.ts";
import { diedLongAgo, goesOnByItself, longDead, lookFirst, pendingWait } from "./wait-out.ts";

/** One play as `gw resume` sees it: whether its run died, and why it is resumed or left. */
export interface ResumeItem {
  play: PlayState;
  resume: boolean;
  why: string;
}

/**
 * Every unfinished play, and whether the run it had died without a person ending it (ORCHID-770): the process is gone
 * (a reboot, a kill), or a signal nobody typed ended it (SIGTERM, a closed terminal). A play somebody runs now, one that
 * waits for a person, one a person stopped and one nobody started are left. Reads only.
 */
export function deadRuns(f: Factory): ResumeItem[] {
  return survey(f).items;
}

/** The same, with the plays whose state.json can't be read or trusted: whether their run died can't be told, so nothing runs them. */
export function survey(f: Factory): { items: ResumeItem[]; damaged: { ref: PlayRef; why: string }[] } {
  const { plays, problems, unverified } = listPlaysWithProblems(f);
  const damaged = [...problems, ...unverified].map(({ ref, message }) => ({ ref, why: message }));
  const bad = (p: PlayState) => unverified.some((x) => x.ref.client === p.client && x.ref.id === p.id);
  return { items: plays.filter((p) => p.status !== "done" && p.status !== "retired" && !bad(p)).map((play) => ({ play, ...judge(f, play) })), damaged };
}

function judge(f: Factory, play: PlayState): { resume: boolean; why: string } {
  const run = inspectRun(f, play);
  const leave = (why: string) => ({ resume: false, why });
  if (run.state === "live") {
    const { pid, host, heartbeatAt } = run.lease!;
    return leave(!pid ? "another gw process is running it" : host === hostName() ? `pid ${pid} is running it` : `${host} runs it (last heartbeat ${heartbeatAt})`);
  }
  const first = earlierPublish(f, play);
  if (first && (play.status === "ready" || play.status === "running")) return leave(`waits for you before it publishes: ${first.why}. Then: gw retry ${refString(play)}`);
  // Killed after a decision or the last answer was recorded, before the play moved. Everything it was given on is checked again.
  if (play.status !== "ready" && goesOnUnasked(f, play)) return { resume: true, why: "it was stopped before what was decided was applied" };
  switch (play.status) {
    case "running":
      // `gw resume` also runs after a reboot with nobody there, so it keeps the limit gw run and the board have.
      if (diedLongAgo(play, run)) return leave(`${longDead(play, run)}. To go on: gw retry ${refString(play)}`);
      return { resume: true, why: `its run died: ${run.reason}` };
    case "ready": {
      // Its attempt closed as interrupted too, but no run of it died: it waits for something that passes with time.
      if (pendingWait(play)) return goesOnByItself(f, play) ? { resume: true, why: "its wait is over" } : leave(`goes on by itself: ${play.statusMessage}`);
      const last = play.attempts.at(-1);
      const words = last?.outcome === "interrupted" ? last.errors[0] ?? "" : /^Interrupted: (.*); gw run resumes$/.exec(play.statusMessage ?? "")?.[1];
      if (words !== undefined && /SIGINT/.test(words)) return leave("a person stopped its run with Ctrl-C");
      if (words !== undefined) return { resume: true, why: `its run was cut short: ${words}` };
      // Killed between two stages: the play was already saved as ready, and only its lease says a run had it.
      if (run.lease) return { resume: true, why: `its run died between stages: pid ${run.lease.pid} on ${run.lease.host} is gone` };
      return leave("ready, and no run of it died");
    }
    case "gate":
      return leave(`waits for your decision at ${stageDef(play.stage, play.deliverable).title}`);
    case "waiting_human":
      return leave(isHeld(play) ? "waits for you to say which client it is for" : "waits for you");
    case "stopped": {
      const open = lookFirst(f, play);
      return leave(`a person stopped it${open ? `, and ${open.why}` : ""}`);
    }
    default:
      return leave(`stopped at ${stageDef(play.stage, play.deliverable).title} (${play.status})`);
  }
}
