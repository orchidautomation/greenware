import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { FactoryError } from "./fsutil.ts";

/**
 * Integrity for engine-owned records that live inside a play folder (state.json, approvals, snapshot.json).
 * Stage agents can write files in their play folder, so the engine signs what it owns with a per-factory
 * secret kept outside every play folder (and denied to agents). A record without a valid signature was
 * written by something other than the engine and is refused.
 */

const cache = new Map<string, Buffer>();

/**
 * The factory's signing key, if it has one on disk. Asking never creates one: a read of a factory cloned without its
 * gitignored secret must report the secret missing, not quietly mint a new key that makes every existing record look
 * forged. Only `signRecord` — a write the engine is making anyway — may create it.
 */
export function readFactorySecret(root: string): Buffer | null {
  const hit = cache.get(root);
  if (hit) return hit;
  const path = join(root, ".greenware", "secret");
  if (!existsSync(path)) return null;
  try {
    chmodSync(path, 0o600);
  } catch {
    /* not ours to tighten: reading it still works */
  }
  const key = Buffer.from(readFileSync(path, "utf8").trim(), "hex");
  cache.set(root, key);
  return key;
}

/** Whether this factory has its signing secret yet; unlike signing, asking never makes one. */
export function hasFactorySecret(root: string): boolean {
  return readFactorySecret(root) !== null;
}

export const MISSING_SECRET_HINT =
  "the factory's signing secret (.greenware/secret) is missing. The secret is gitignored, so a factory moved through git doesn't carry it: copy the original .greenware/secret over from the machine that ran these plays, by a secure channel and never through git";

/**
 * What to say about an engine-signed record that doesn't verify. A factory with no secret at all is a different,
 * recoverable state from a hand edit, and a caller must not report it as one.
 */
export function unverifiedRecordProblem(root: string, file: string): string {
  return hasFactorySecret(root) ? `${file} failed signature verification (edited by hand?)` : `${file} can't be verified: ${MISSING_SECRET_HINT}`;
}

/** The signing key, minting it if the factory has none. Reached only from `signRecord`: a read never mints one. */
function factorySecret(root: string): Buffer {
  const have = readFactorySecret(root);
  if (have) return have;
  const path = join(root, ".greenware", "secret");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, randomBytes(32).toString("hex"), { mode: 0o600 });
  chmodSync(path, 0o600);
  const key = Buffer.from(readFileSync(path, "utf8").trim(), "hex");
  cache.set(root, key);
  return key;
}

/** Stable JSON: keys sorted, so the signature does not depend on property order. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function signRecord<T extends Record<string, unknown>>(root: string, record: T): T & { mac: string } {
  const { mac: _old, ...body } = record as T & { mac?: string };
  const mac = createHmac("sha256", factorySecret(root)).update(canonical(body)).digest("hex");
  return { ...(body as T), mac };
}

/**
 * A value's hash under the factory's secret: equal values match, and without the secret nobody can guess the value from
 * it, as they could from a plain hash of a short filter. Null in a factory without its secret, where none is made.
 */
export function keyedHash(root: string, value: string): string | null {
  const key = readFactorySecret(root);
  return key && createHmac("sha256", key).update(value).digest("hex");
}

/** Before a keyed hash in a committed record, so an older record's plain hash is never read as one. */
const KEYED = "keyed:";

/** What a committed record keeps of a value it leaves out or that holds something private: its keyed hash, marked as one. */
export function fingerprintOf(root: string, value: string): string {
  const hash = keyedHash(root, value);
  if (!hash) throw new FactoryError(`can't record a fingerprint: ${MISSING_SECRET_HINT}`);
  return `${KEYED}${hash}`;
}

export const isKeyed = (recorded: string) => recorded.startsWith(KEYED);

export function verifyRecord(root: string, record: Record<string, unknown>): boolean {
  const { mac, ...body } = record;
  if (typeof mac !== "string" || mac.length !== 64) return false;
  const key = readFactorySecret(root);
  if (!key) return false; // no secret: nothing can be verified, and nothing was created to pretend otherwise
  const expected = createHmac("sha256", key).update(canonical(body)).digest();
  const got = Buffer.from(mac, "hex");
  return got.length === expected.length && timingSafeEqual(got, expected);
}
