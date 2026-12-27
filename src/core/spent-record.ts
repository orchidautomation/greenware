/**
 * Each play's own signed copy of what the ledger says of it (ORCHID-742): its guarded calls, what their runs cost, and
 * what a person recorded about them. The client's ledger is one file nobody signs and git never has, so an older backup
 * put back, or a file emptied or deleted, would read as credits never spent. The copy only ever gains lines. What the
 * ledger no longer holds is read from here, so the credit limit counts it, and the gate and `gw doctor` say so.
 *
 * It is kept in `.greenware/spent/`, which no stage can write. A play from before it has none until its next Clay call
 * or gate, and nothing is said about one that isn't there.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Factory } from "./factory.ts";
import { requireReadable, writeAtomic } from "./fsutil.ts";
import { canonical, signRecord, verifyRecord } from "./integrity.ts";
import { ledgerPath } from "./ledger.ts";
import { type MeterLine, meterLines } from "./meter.ts";
import { listPlays, loadPlay, type PlayRef, refString } from "./play.ts";
import type { PlayState } from "./schemas.ts";

type Of = Pick<PlayState, "client" | "id" | "createdAt">;
interface Kept {
  lines: MeterLine[];
  keys: string[];
}

export const spentRecordPath = (f: Factory, ref: PlayRef): string => join(f.root, ".greenware", "spent", ref.client, `${ref.id}.json`);

const read = new Map<string, { file: string; kept: Kept | "unsigned"; createdAt?: string }>();

/** The play's copy: null when it has none, "unsigned" when the engine didn't write what is there. */
function keptOf(f: Factory, play: Of): Kept | "unsigned" | null {
  const path = spentRecordPath(f, play);
  if (!existsSync(path)) return null;
  const { ino, size, mtimeMs, ctimeMs } = statSync(path);
  const file = [ino, size, mtimeMs, ctimeMs].join(" ");
  let hit = read.get(path);
  if (hit?.file !== file) {
    hit = { file, kept: "unsigned" };
    try {
      const raw = JSON.parse(readFileSync(path, "utf8")) as { play?: unknown; createdAt?: string; lines?: MeterLine[] };
      if (raw.play === refString(play) && Array.isArray(raw.lines) && verifyRecord(f.root, raw)) hit = { ...hit, kept: { lines: raw.lines, keys: raw.lines.map(canonical) }, createdAt: raw.createdAt };
    } catch {
      /* not JSON: not what the engine wrote */
    }
    read.set(path, hit);
  }
  // One an earlier play of the same name left isn't this one's.
  return hit.kept !== "unsigned" && hit.createdAt !== play.createdAt ? null : hit.kept;
}

/** Whether the play's copy is there and can't be trusted, so the ledger can't be compared with it. */
export const spentRecordUnsigned = (f: Factory, play: Of): boolean => keptOf(f, play) === "unsigned";

/** Worked out once for a ledger and a copy that haven't changed: the board asks for every play. */
const worked = new WeakMap<readonly MeterLine[], Map<Kept, MeterLine[]>>();

/** What the play's copy holds and the ledger no longer does. `ledger` is asked for only when there is a copy. */
function missing(f: Factory, play: Of, ledger: () => readonly MeterLine[]): MeterLine[] {
  const kept = keptOf(f, play);
  if (!kept || kept === "unsigned") return [];
  const lines = ledger();
  const known = worked.get(lines) ?? new Map<Kept, MeterLine[]>();
  worked.set(lines, known);
  let lost = known.get(kept);
  if (!lost) {
    const name = refString(play);
    const there = new Set(lines.filter((l) => l.play === name || l.phase === "resolved").map(canonical));
    lost = kept.lines.filter((_, i) => !there.has(kept.keys[i]!));
    known.set(kept, lost);
  }
  return lost;
}

/** What the ledger no longer holds of the play, though it did. Empty for a play that has no copy yet. */
export const lostLines = (f: Factory, play: Of): MeterLine[] => missing(f, play, () => meterLines(ledgerPath(f, play.client)));

/** The same for each play of the client that lost any, by its ref. */
export function lostByPlay(f: Factory, clientId: string): Map<string, MeterLine[]> {
  let read: MeterLine[] | undefined;
  const ledger = () => (read ??= meterLines(ledgerPath(f, clientId)));
  return new Map(listPlays(f, clientId).map((p): [string, MeterLine[]] => [refString(p), missing(f, p, ledger)]).filter(([, lost]) => lost.length));
}

/** The same for the whole client. */
export const lostOfClient = (f: Factory, clientId: string): MeterLine[] => [...lostByPlay(f, clientId).values()].flat();

/** The ledger's lines and the lost ones, each where its time puts it: what a line means depends on those before it. */
function merged(ledger: readonly MeterLine[], lost: readonly MeterLine[]): MeterLine[] {
  const out: MeterLine[] = [];
  let i = 0;
  for (const line of ledger) {
    while (i < lost.length && String(lost[i]!.ts) < String(line.ts)) out.push(lost[i++]!);
    out.push(line);
  }
  return [...out, ...lost.slice(i)];
}

/** The ledger's lines with what it lost of this play put back. */
export function wholeLines(f: Factory, play: Of): MeterLine[] {
  const ledger = meterLines(ledgerPath(f, play.client));
  const lost = missing(f, play, () => ledger);
  return lost.length ? merged(ledger, lost) : ledger;
}

/** Adds to the play's copy what the ledger holds of it that the copy doesn't. Called after each line that counts, and when its gate is shown or approved. */
export function keepSpent(f: Factory, ref: PlayRef): void {
  const play = loadPlay(f, ref);
  const kept = keptOf(f, play);
  if (kept === "unsigned") return; // never replaced: the gate and `gw doctor` say so until a person has looked
  requireReadable(ledgerPath(f, play.client));
  const name = refString(play);
  const calls = new Set<unknown>();
  // Lines of an earlier play of the same name are older than this one, unless the clock was set back since.
  const born = Date.parse(play.createdAt) > Date.now() ? 0 : Date.parse(play.createdAt);
  const own = meterLines(ledgerPath(f, play.client)).filter((l) => {
    if (l.play === name && l.callId !== undefined) calls.add(l.callId);
    return (l.play === name && !(Date.parse(String(l.ts)) < born)) || (l.phase === "resolved" && calls.has(l.callId));
  });
  const have = new Set(kept?.keys);
  const fresh = own.filter((l) => !have.has(canonical(l)));
  if (!fresh.length) return;
  const record = { play: name, createdAt: play.createdAt, lines: merged(fresh, kept?.lines ?? []) };
  writeAtomic(spentRecordPath(f, play), `${JSON.stringify(signRecord(f.root, record))}\n`);
}
