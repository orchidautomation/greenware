import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { Factory } from "../core/factory.ts";
import { damageFrom, type PlayDamage } from "../core/gate-replan.ts";
import { gateHash } from "../core/gates.ts";
import { type InboxItem as StoppedItem, playItems } from "../core/inbox.ts";
import { activeAck, loadAcks } from "../core/inbox-acks.ts";
import { loadPlay, playDir, type PlayRef, refString } from "../core/play.ts";
import { clientLines as readClient } from "./now.ts";
import { type BoardRow, type DetailLine, detailLines as readDetail, gateOf } from "./model.ts";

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

/** The plays that stopped and wait for a person, as `gw inbox` lists them: the board's inbox names them above the questions. */
export function readStopped(f: Factory, rows: BoardRow[]): StoppedItem[] {
  return rows
    .filter((r) => r.dead || r.play.status === "manual" || r.play.status === "blocked")
    .flatMap((r) => {
      try {
        return playItems(f, r.play).filter((x) => !activeAck(loadAcks(f, x.client), x));
      } catch {
        return []; // the next look finds the play damaged and names the file
      }
    });
}
