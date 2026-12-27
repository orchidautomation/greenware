import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Factory } from "./factory.ts";
import { requireReadable } from "./fsutil.ts";
import { type Ledger, ledgerOf, ledgerPath } from "./ledger.ts";
import { meterLinesOf } from "./meter.ts";
import type { LedgerMark, PlayState } from "./schemas.ts";
import { lostAfter } from "./spent-record.ts";

/**
 * Which ledger lines a run wrote, by where they stand in the file and never by their time: a clock that steps back
 * during a stage dates the stage's own calls before it began (ORCHID-761).
 */

const hash = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

function bytesOf(f: Factory, clientId: string): Buffer {
  requireReadable(ledgerPath(f, clientId)); // a link whose file is gone is no empty ledger
  try {
    return readFileSync(ledgerPath(f, clientId));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return Buffer.alloc(0);
    throw e;
  }
}

/** Where the client's ledger ends now: taken before a run's first call to Clay. */
export function markLedger(f: Factory, clientId: string): LedgerMark {
  const b = bytesOf(f, clientId);
  return { bytes: b.length, sha: hash(b) };
}

/** The ledger's bytes, when what they hold up to `mark` is still what it was; else null. */
function unchangedTo(f: Factory, clientId: string, mark: LedgerMark | undefined): Buffer | null {
  if (!mark) return null;
  let b: Buffer;
  try {
    b = bytesOf(f, clientId);
  } catch {
    return null;
  }
  return b.length < mark.bytes || hash(b.subarray(0, mark.bytes)) !== mark.sha ? null : b;
}

/** What the ledger held at `mark`, or null when that can't be told (see ledgerSince). */
export function ledgerUntil(f: Factory, clientId: string, mark: LedgerMark | undefined): Ledger | null {
  const b = unchangedTo(f, clientId, mark);
  return b && ledgerOf(b.subarray(0, mark!.bytes).toString("utf8"));
}

/**
 * What the ledger holds after `mark`, or null when that can't be told: the file is shorter than it was, holds something
 * else before the mark, or can't be read, or an older gw began the run and left no mark. With `play`, what the ledger
 * lost of it since then counts too: its own copy may still hold the answer to a call, or the call itself.
 */
export function ledgerSince(f: Factory, clientId: string, mark: LedgerMark | undefined, play?: PlayState): Ledger | null {
  const b = unchangedTo(f, clientId, mark);
  if (!b || !mark) return null;
  const lost = play ? lostAfter(f, play, meterLinesOf(b.subarray(0, mark.bytes).toString("utf8")).length) : [];
  return ledgerOf(b.subarray(mark.bytes).toString("utf8"), undefined, lost);
}
