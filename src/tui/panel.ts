import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { boardOrder, stageCells } from "../cli/board.ts";
import type { Factory } from "../core/factory.ts";
import { damageFrom, type PlayDamage } from "../core/gate-replan.ts";
import { gateHash } from "../core/gates.ts";
import { type InboxItem as StoppedItem, playItems } from "../core/inbox.ts";
import { activeAck, loadAcks } from "../core/inbox-acks.ts";
import { listPlays, loadPlay, playDir, type PlayRef, refString } from "../core/play.ts";
import { loadQuestions, openQuestions } from "../core/questions.ts";
import type { PlayState } from "../core/schemas.ts";
import { clientLines as readClient } from "./now.ts";
import { boardModel, type BoardModel, boardRow, type BoardRow, type DetailLine, detailLines as readDetail, gateOf, type InboxItem, inboxItems, loadBoard, runDied } from "./model.ts";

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

/** "Can't read plays/acme/p-02/plan.md. ", for the damaged plays (no row on the board) whose file can be named, or "". */
export function damagedFiles(f: Factory, damaged: PlayDamage[]): string {
  const files = damaged.slice(0, 3).flatMap((d) => d.file ?? unreadableFile(f, d) ?? []);
  return files.length ? `Can't read ${files.join(", ")}. ` : "";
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

/** The error reading what a play's row and questions are made from, or "". */
function rowProblem(f: Factory, play: PlayState): string {
  try {
    boardRow(f, play);
    loadQuestions(f, play);
    return "";
  } catch (e) {
    return cantRead(f, play, e);
  }
}

/** A board that has read nothing yet. */
const NO_ROWS = boardModel([], 0);

/**
 * The board's model, whatever one play's files do: when a file can't be read, `unread` names it, every play's own state
 * is still read, and only what the file is needed for (that play's waiting time and credits) stays as it `was`.
 */
export function readBoard(f: Factory, client: string | undefined, was: BoardModel = NO_ROWS): { model: BoardModel; unread: string } {
  try {
    return { model: loadBoard(f, Date.now(), client), unread: "" };
  } catch (e) {
    let unread = "";
    const rows = boardOrder(listPlays(f, client), f).map((play): BoardRow => {
      try {
        const row = boardRow(f, play);
        loadQuestions(f, play);
        return row;
      } catch (problem) {
        unread ||= cantRead(f, play, problem);
        const old = was.rows.find((r) => r.ref === refString(play));
        const dead = runDied(f, play);
        return { ref: refString(play), play, dead, cells: stageCells(play, dead), waitingMin: old?.play.status === play.status ? old.waitingMin : null, credits: old?.credits ?? null };
      }
    });
    return { model: boardModel(rows, readInbox(f, client).length, was.damaged), unread: unread || `Can't read everything: ${(e as Error).message.split("\n")[0]}. next: gw doctor` };
  }
}

/** The plays that stopped and wait for a person, as `gw inbox` lists them: the board's inbox names them above the questions. */
export function readStopped(f: Factory, rows: BoardRow[]): StoppedItem[] {
  return rows
    .filter((r) => r.dead || r.play.status === "manual" || r.play.status === "blocked")
    .flatMap((r) => {
      try {
        return playItems(f, r.play).filter((x) => !activeAck(loadAcks(f, x.client), x));
      } catch {
        return []; // readBoard names the file that can't be read
      }
    });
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
