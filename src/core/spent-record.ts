/**
 * Each play's own signed copy of what the ledger says of it (ORCHID-742): its guarded calls, what their runs cost, and
 * what a person recorded about them. The client's ledger is one file nobody signs and git never has, so an older backup
 * put back, or a file emptied or deleted, would read as credits never spent. The copy only ever gains lines. What the
 * ledger no longer holds is read from here, so the credit limit counts it, and the gate and `gw doctor` say so.
 *
 * It is kept in `.greenware/spent/`, which no stage can write. A play from before it has none until its next Clay call
 * or gate, and nothing is said about one that isn't there.
 */
import { accessSync, constants, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeSignedRecord } from "./artifacts.ts";
import { diskProblem } from "./disk.ts";
import type { Factory } from "./factory.ts";
import { FactoryError, requireReadable } from "./fsutil.ts";
import { canonical, verifyRecord } from "./integrity.ts";
import { ledgerPath } from "./ledger.ts";
import { firstLine, type MeterLine, meterLines } from "./meter.ts";
import { listPlays, loadPlay, type PlayRef, refString } from "./play.ts";
import { type PlayState, SpentRecord } from "./schemas.ts";

type Of = Pick<PlayState, "client" | "id" | "createdAt">;
interface Kept {
  lines: MeterLine[];
  keys: string[];
}

export const spentRecordPath = (f: Factory, ref: PlayRef): string => join(f.root, ".greenware", "spent", ref.client, `${ref.id}.json`);

const read = new Map<string, { file: string; kept: Kept | "unsigned"; createdAt?: string }>();

const errorCode = (e: unknown): string => (e as NodeJS.ErrnoException).code ?? "";
const NO_PERMISSION = ["EACCES", "EPERM"];

/** The play's copy: null when it has none, "unsigned" when the engine didn't write what is there, "unreadable" when this user may not read it. */
function keptOf(f: Factory, play: Of): Kept | "unsigned" | "unreadable" | null {
  const path = spentRecordPath(f, play);
  let file: string;
  try {
    const { ino, size, mtimeMs, ctimeMs } = statSync(path);
    file = [ino, size, mtimeMs, ctimeMs].join(" ");
  } catch (e) {
    return NO_PERMISSION.includes(errorCode(e)) ? "unreadable" : null;
  }
  let hit = read.get(path);
  if (hit?.file !== file) {
    hit = { file, kept: "unsigned" };
    try {
      const raw = SpentRecord.parse(JSON.parse(readFileSync(path, "utf8")));
      if (raw.play === refString(play) && verifyRecord(f.root, raw)) hit = { ...hit, kept: { lines: raw.lines, keys: raw.lines.map(canonical) }, createdAt: raw.createdAt };
    } catch (e) {
      if (NO_PERMISSION.includes(errorCode(e))) return "unreadable";
      /* not JSON, or another shape: not what the engine wrote */
    }
    read.set(path, hit);
  }
  // One an earlier play of the same name left isn't this one's.
  return typeof hit.kept !== "string" && hit.createdAt !== play.createdAt ? null : hit.kept;
}

/** Why the ledger can't be compared with the play's copy, though there is one; else null. */
export function spentRecordProblem(f: Factory, play: Of): "unsigned" | "unreadable" | null {
  const kept = keptOf(f, play);
  return typeof kept === "string" ? kept : null;
}

/** Throws, naming the folder and what gives it back, when the play's copy couldn't be written: asked before a call goes on the ledger, which would else be left there unanswered. */
export function requireSpentFolder(f: Factory, ref: PlayRef): void {
  const dir = dirname(spentRecordPath(f, ref));
  try {
    mkdirSync(dir, { recursive: true });
    accessSync(dir, constants.W_OK | constants.X_OK);
  } catch (e) {
    const problem = diskProblem(e as Error, [dir]);
    throw problem ? Object.assign(new FactoryError(problem.message), { code: problem.code }) : e;
  }
}

interface Compared {
  /** What the play's copy holds and the ledger no longer does. */
  lost: MeterLine[];
  /** The ledger with that put back. */
  whole: readonly MeterLine[];
}

/** Worked out once for a ledger and a copy that haven't changed: the board asks for every play. */
const worked = new WeakMap<readonly MeterLine[], Map<Kept, Compared>>();

/** The play's copy against its client's ledger. `ledger` is asked for only when there is a copy; null when there is none. */
function compared(f: Factory, play: Of, ledger: () => readonly MeterLine[]): Compared | null {
  const kept = keptOf(f, play);
  if (!kept || typeof kept === "string") return null;
  const lines = ledger();
  const known = worked.get(lines) ?? new Map<Kept, Compared>();
  worked.set(lines, known);
  let result = known.get(kept);
  if (!result) known.set(kept, (result = compare(lines, kept, play)));
  return result;
}

/**
 * What a line means depends on the lines before it, so the lost ones go back where they were: by the lines that both files
 * still have, never by time, because lines can share a millisecond and a clock can be set back. Only among other plays'
 * lines is a time all there is to go by. The play's own lines that the copy doesn't have yet were written after it.
 */
function compare(ledger: readonly MeterLine[], kept: Kept, play: Of): Compared {
  const name = refString(play);
  const place = new Map(kept.keys.map((key, i) => [key, i]));
  const placeOf = ledger.map((l) => (l.play === name || l.phase === "resolved" ? place.get(canonical(l)) : undefined));
  const there = new Set(placeOf);
  const isLost = kept.keys.map((key) => !there.has(place.get(key)));
  const lost = kept.lines.filter((_, i) => isLost[i]);
  if (!lost.length) return { lost, whole: ledger };
  const whole: MeterLine[] = [];
  let next = 0;
  const putBack = (until: number) => {
    for (; next < until; next++) if (isLost[next]) whole.push(kept.lines[next]!);
  };
  const first = firstLine(ledger, play.createdAt);
  for (const [at, line] of ledger.entries()) {
    const i = placeOf[at];
    if (i !== undefined) {
      putBack(i);
      next = Math.max(next, i + 1);
    } else if (line.play === name && at >= first) putBack(kept.lines.length);
    else while (isLost[next] && String(kept.lines[next]!.ts) <= String(line.ts)) putBack(next + 1);
    whole.push(line);
  }
  putBack(kept.lines.length);
  return { lost, whole };
}

/** What the ledger no longer holds of the play, though it did. Empty for a play that has no copy yet. */
export const lostLines = (f: Factory, play: Of): MeterLine[] => compared(f, play, () => meterLines(ledgerPath(f, play.client)))?.lost ?? [];

/** Of those, the ones that stood after the ledger's first `count` lines (`meterLinesOf`): what a run lost, not what was lost before it. One lost right at that place counts, because nothing tells which it was. */
export function lostAfter(f: Factory, play: Of, count: number): MeterLine[] {
  const found = compared(f, play, () => meterLines(ledgerPath(f, play.client)));
  if (!found?.lost.length) return [];
  const lost = new Set(found.lost);
  let before = 0;
  return found.whole.filter((l) => (lost.has(l) ? before >= count : (before++, false)));
}

/** `lostLines` for each play of the client that lost any, by its ref. */
export function lostByPlay(f: Factory, clientId: string): Map<string, MeterLine[]> {
  let read: MeterLine[] | undefined;
  const ledger = () => (read ??= meterLines(ledgerPath(f, clientId)));
  return new Map(listPlays(f, clientId).map((p): [string, MeterLine[]] => [refString(p), compared(f, p, ledger)?.lost ?? []]).filter(([, lost]) => lost.length));
}

/** The same for the whole client. */
export const lostOfClient = (f: Factory, clientId: string): MeterLine[] => [...lostByPlay(f, clientId).values()].flat();

/** The ledger's lines with what it lost of this play put back. */
export function wholeLines(f: Factory, play: Of): readonly MeterLine[] {
  const ledger = meterLines(ledgerPath(f, play.client));
  return compared(f, play, () => ledger)?.whole ?? ledger;
}

/** Adds to the play's copy what the ledger holds of it that the copy doesn't. Called after each line that counts, and when its gate is shown or approved. */
export function keepSpent(f: Factory, ref: PlayRef): void {
  const play = loadPlay(f, ref);
  const kept = keptOf(f, play);
  if (typeof kept === "string") return; // never replaced: the gate and `gw doctor` say so until a person has looked
  requireReadable(ledgerPath(f, play.client));
  const name = refString(play);
  const lines = meterLines(ledgerPath(f, play.client));
  const first = firstLine(lines, play.createdAt);
  const calls = new Set<unknown>(kept?.lines.flatMap((l) => (l.callId === undefined ? [] : [l.callId])));
  const own = lines.filter((l, at) => {
    if (at < first) return false;
    if (l.play === name && l.callId !== undefined) calls.add(l.callId);
    return l.play === name || (l.phase === "resolved" && calls.has(l.callId));
  });
  const have = new Set(kept?.keys);
  const fresh = own.filter((l) => !have.has(canonical(l)));
  if (!fresh.length) return;
  writeSignedRecord(f, spentRecordPath(f, play), "spent record", { play: name, createdAt: play.createdAt, lines: [...(kept?.lines ?? []), ...fresh] });
}
