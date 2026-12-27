import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Factory } from "./factory.ts";
import { requireReadable } from "./fsutil.ts";
import { type Ledger, ledgerOf, ledgerPath } from "./ledger.ts";
import type { LedgerMark } from "./schemas.ts";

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

/**
 * What the ledger holds after `mark`, or null when that can't be told: the file is shorter than it was, holds something
 * else before the mark, or can't be read, or an older gw began the run and left no mark.
 */
export function ledgerSince(f: Factory, clientId: string, mark: LedgerMark | undefined): Ledger | null {
  if (!mark) return null;
  let b: Buffer;
  try {
    b = bytesOf(f, clientId);
  } catch {
    return null;
  }
  if (b.length < mark.bytes || hash(b.subarray(0, mark.bytes)) !== mark.sha) return null;
  return ledgerOf(b.subarray(mark.bytes).toString("utf8"));
}
