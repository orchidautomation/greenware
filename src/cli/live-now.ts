import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Factory } from "../core/factory.ts";
import { isUnread, livePlay, targetOf } from "../core/live-plays.ts";
import { workflowUrl } from "../core/live-starts.ts";
import { type PauseRecord, standingPause } from "../core/pause-record.ts";
import { playDir, type PlayRef, refString } from "../core/play.ts";
import { visible } from "../core/reasons.ts";
import type { PlayState } from "../core/schemas.ts";
import { bold, green, wrapHanging, yellow } from "./format.ts";

/**
 * What a person needs once a workflow is published (ORCHID-804): where it is in Clay, and the first live check. It goes
 * by the publish record and the pause record, and says "live" only while neither gives a reason to doubt it. What Clay
 * runs at this moment is what `gw check` reads.
 */

/** What stands after `gw check <client>`, the step that is left once a play is live. */
export const CHECK_LIVE = "reads in Clay what runs now";
const FIRST_CHECK = "## First live check";

/** ops.md's section on the first real run, as Publish wrote it, or none when no step needs one. */
function firstCheck(f: Factory, ref: PlayRef): string[] {
  const path = join(playDir(f, ref), "ops.md");
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, "utf8").split("\n");
  const from = lines.indexOf(FIRST_CHECK);
  if (from < 0) return [];
  const rest = lines.slice(from + 1);
  const to = rest.findIndex((l) => l.startsWith("## "));
  return (to < 0 ? rest : rest.slice(0, to)).map((l) => visible(l).trimEnd().replaceAll("`", "").replaceAll("**", ""));
}

/** Why a play isn't called live: it was paused, or what the pause did can't be told. */
function pausedSays(f: Factory, ref: PlayRef): string | null {
  const name = refString(ref);
  let record: PauseRecord | null;
  try {
    record = standingPause(f, ref);
  } catch (e) {
    return `Published, and paused as far as Greenware can tell: ${(e as Error).message}`;
  }
  if (!record) return null;
  const on = `on ${record.pausedAt.slice(0, 10)}`;
  if (record.resuming) return `Published, and paused ${on}. Its resume didn't finish: gw resume ${name}`;
  return record.proven ? `Published, and paused with gw pause ${on}. To start it again: gw resume ${name}` : `Published. gw pause ${on} couldn't prove that everything that starts it is stopped: gw pause ${name}`;
}

/** Empty for a play that isn't past Publish, and for one that makes no workflow. */
export function liveNowLines(f: Factory, play: PlayState, width: number): string[] {
  if (play.deliverable !== "workflow" || play.stage !== "document" || play.status === "retired") return [];
  const got = livePlay(f, play);
  if (!got) return [];
  const live = targetOf(got);
  const doubt = isUnread(got)
    ? `Not confirmed live: ${got.problem}. Look at it in Clay${live ? "" : ", under Workflows"}`
    : !got.publishedSnapshotId
      ? "Not confirmed live: its publish record names no version. Look at it in Clay"
      : pausedSays(f, play) ?? (play.liveNotes?.wrong ? "Published, but not all of it runs: a step that writes or sends stays off" : null);
  const url = live && (live.url?.startsWith("https://") ? visible(live.url) : workflowUrl(live.workflowId));
  const check = live ? firstCheck(f, play) : [];
  while (check.length && !check.at(-1)) check.pop();
  return [
    ...(doubt ? wrapHanging(doubt, width).map((l) => yellow(l)) : [green("Live in Clay:")]),
    ...(url ? [`  ${url}`] : []),
    ...(check.length ? ["", bold("First live check"), ...check.flatMap((l) => (l ? wrapHanging(l, width - 2, /^\d+\. /.test(l) ? "   " : /^- /.test(l) ? "  " : "").map((x) => `  ${x}`) : [""])).slice(check[0] ? 0 : 1)] : []),
  ];
}
