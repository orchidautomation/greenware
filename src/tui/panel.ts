import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { boardOrder, stageCells } from "../cli/board.ts";
import { creditEstimate, spentCredits } from "../core/credits.ts";
import type { Factory } from "../core/factory.ts";
import { damageFrom } from "../core/gate-replan.ts";
import { gateHash } from "../core/gates.ts";
import { listPlays, loadPlay, playDir, type PlayRef, readEvents, refString } from "../core/play.ts";
import { loadQuestions, openQuestions } from "../core/questions.ts";
import type { PlayState } from "../core/schemas.ts";
import { clientLines as readClient } from "./now.ts";
import { type BoardModel, type DetailLine, detailLines as readDetail, gateOf, type InboxItem, inboxItems, loadBoard } from "./model.ts";

/**
 * The detail panel's lines, or which file couldn't be read. The panel must not throw: the board's framework then stops
 * drawing it without a word, and a person would go on reading a plan that has since changed (ORCHID-742).
 */
const orWhy = <A extends unknown[]>(read: (...args: A) => DetailLine[]) => (...args: A): DetailLine[] => {
  try {
    return read(...args);
  } catch (e) {
    return [{ text: `Can't be read: ${(e as Error).message.split("\n")[0]}`, tone: "bad" }, { text: "next: gw doctor", tone: "id" }];
  }
};

export const detailLines = orWhy(readDetail);
export const clientLines = orWhy(readClient);

/** The play's file that can't be read, for a read error that names none (a failed read, unlike a failed open, doesn't). */
function unreadableFile(f: Factory, ref: PlayRef): string | undefined {
  const dir = playDir(f, ref);
  try {
    const path = readdirSync(dir).filter((n) => /\.(md|jsonl?)$/.test(n)).map((n) => join(dir, n)).find((p) => {
      try {
        return void readFileSync(p);
      } catch {
        return true;
      }
    });
    return path && relative(f.root, path);
  } catch {
    return undefined;
  }
}

/** One line a person can act on for a file of `ref` that couldn't be read. */
function cantRead(f: Factory, ref: PlayRef, e: unknown): string {
  const { file, problem } = damageFrom(f, ref, e);
  return `Can't read ${file ?? unreadableFile(f, ref) ?? `a file of ${refString(ref)} (${problem})`}. next: gw doctor`;
}

/** Which version of a play's review is on disk (its gate's hash), or why it can't be shown. One of the two is "". */
export function reviewOnDisk(f: Factory, ref: PlayRef): { version: string; problem: string } {
  try {
    const play = loadPlay(f, ref);
    const gate = gateOf(play);
    const version = gate && play.status === "gate" ? gateHash(f, ref, gate) : "none"; // decided meanwhile
    readDetail(f, play, "Review");
    return { version, problem: "" };
  } catch (e) {
    return { version: "", problem: cantRead(f, ref, e) };
  }
}

/** The error reading what a play's row is made from, or "". */
function rowProblem(f: Factory, play: PlayState): string {
  try {
    readEvents(f, play);
    loadQuestions(f, play);
    creditEstimate(f, play);
    spentCredits(f, play);
    return "";
  } catch (e) {
    return cantRead(f, play, e);
  }
}

/**
 * The board's model, whatever one play's files do: when a file can't be read, `unread` names it, every play's own state
 * is still read, and only what the file is needed for (waiting times, credits) stays as it `was`.
 */
export function readBoard(f: Factory, client: string | undefined, was: BoardModel): { model: BoardModel; unread: string } {
  try {
    return { model: loadBoard(f, Date.now(), client), unread: "" };
  } catch (e) {
    const plays = boardOrder(listPlays(f, client));
    const rows = plays.map((play) => {
      const old = was.rows.find((r) => r.ref === refString(play));
      return { ref: refString(play), play, cells: stageCells(play), waitingMin: old?.play.status === play.status ? old.waitingMin : null };
    });
    const by = (...statuses: string[]) => plays.filter((p) => statuses.includes(p.status)).length;
    const counts = { running: by("running", "ready"), questions: readInbox(f, client).length, gates: by("gate"), stopped: by("manual", "blocked", "stopped"), done: by("done") };
    return { model: { ...was, rows, counts }, unread: plays.map((p) => rowProblem(f, p)).find(Boolean) ?? `Can't read everything: ${(e as Error).message.split("\n")[0]}. next: gw doctor` };
  }
}

/** The open questions, without those of a play whose questions can't be read (readBoard names it). */
export function readInbox(f: Factory, client: string | undefined): InboxItem[] {
  try {
    return inboxItems(f, client);
  } catch {
    return listPlays(f, client)
      .filter((p) => p.status === "waiting_human" && !rowProblem(f, p))
      .flatMap((play) => openQuestions(loadQuestions(f, play)).map((question) => ({ ref: refString(play), play, question })));
  }
}
