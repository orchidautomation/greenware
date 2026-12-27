import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { isThere } from "./disk.ts";
import { FactoryError } from "./fsutil.ts";
import { signedFile } from "./signed-files.ts";

/**
 * Integrity for engine-owned records that live inside a play folder (state.json, approvals, snapshot.json).
 * Stage agents can write files in their play folder, so the engine signs what it owns with a per-factory
 * secret kept outside every play folder (and denied to agents). A record without a valid signature was
 * written by something other than the engine and is refused.
 */

const cache = new Map<string, Buffer>();

export const secretPath = (root: string) => join(root, ".greenware", "secret");

/** What is at the key's path. A folder counts as nothing gw wrote; a refusal (no permission, a disk error) throws. */
export function keyText(root: string): string | null {
  try {
    return readFileSync(secretPath(root), "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? "";
    if (["ENOENT", "ENOTDIR"].includes(code)) return null;
    if (code === "EISDIR") return "";
    throw e;
  }
}

/** What gw writes: 32 random bytes as hex. Anything else (empty, cut short) would sign with a key anyone could guess. */
const WHOLE_KEY = /^[0-9a-f]{64}$/i;
export const isWholeKey = (text: string) => WHOLE_KEY.test(text.trim());

/**
 * The factory's signing key, if it has a whole one on disk. Asking never creates one: a read of a factory cloned
 * without its gitignored secret must report the secret missing, not quietly mint a new key that makes every existing
 * record look forged. Only `ensureSigningKey`, before a write the engine is making anyway, may create it.
 */
export function readFactorySecret(root: string): Buffer | null {
  const hit = cache.get(root);
  if (hit) return hit;
  let text: string | null;
  try {
    text = keyText(root);
  } catch {
    return null; // secretHint says what refused
  }
  if (text === null || !isWholeKey(text)) return null;
  try {
    chmodSync(secretPath(root), 0o600);
  } catch {
    /* not ours to tighten: reading it still works */
  }
  const key = Buffer.from(text.trim(), "hex");
  cache.set(root, key);
  return key;
}

/** Whether this factory has its signing secret, whole; unlike signing, asking never makes one. */
export function hasFactorySecret(root: string): boolean {
  return readFactorySecret(root) !== null;
}

/** Runs `work` with this factory's key in use for `copy`, a scratch copy of it: the key itself is never written there. */
export function withKeyOf<T>(root: string, copy: string, work: () => T): T {
  const key = readFactorySecret(root);
  if (key) cache.set(copy, key);
  try {
    return work();
  } finally {
    cache.delete(copy);
  }
}

export const COPY_ORIGINAL = "copy the original .greenware/secret over from the machine that ran these plays, by a secure channel and never through git";
export const MISSING_SECRET_HINT =
  `the factory's signing secret (.greenware/secret) is missing. The secret is gitignored, so a factory moved through git doesn't carry it: ${COPY_ORIGINAL}`;

/** Why the factory's signing secret can't be used, and what brings it back. Never shows anything of its contents. */
export function secretHint(root: string): string {
  let text: string | null;
  try {
    text = keyText(root);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? "unknown error";
    return `the factory's signing secret (.greenware/secret) can't be read (${code}), so gw can't say whether it is whole. A person gives this user back the permission to open .greenware and read the file in it, then runs the command again`;
  }
  if (text === null) return MISSING_SECRET_HINT;
  const folder = statSync(secretPath(root), { throwIfNoEntry: false })?.isDirectory();
  const damaged = `the factory's signing secret (.greenware/secret) is damaged: ${folder ? "a folder has its name, and gw wrote a file" : "it is empty, cut short or not what gw wrote"}`;
  return holdsPlays(root) ? `${damaged}. ${COPY_ORIGINAL[0]!.toUpperCase()}${COPY_ORIGINAL.slice(1)}` : `${damaged}. This factory has no plays. gw doctor --fix, which a person runs from their own shell, makes a new one if nothing here was signed with it`;
}

/**
 * The hint, with the command that brings the secret over from the computer that has it. The command is for a person: a
 * stage's agent, which reads what gw prints inside its stage, never sees it, and neither does one whose key only can't be read.
 */
export function secretHelp(root: string, signed: string | null = null): string {
  const hint = `${secretHint(root)}${signed ? `. ${signed} was signed with it` : ""}`;
  if (process.env.GW_STAGE || process.env.GW_PLAY || process.env.GW_STAGE_PROOF || !hint.includes(COPY_ORIGINAL.slice(1)) || !(signed || holdsPlays(root))) return hint;
  return `${hint}. A person runs this in their own terminal, from this factory's folder, with the other computer and its factory folder filled in:
  mkdir -p .greenware && scp <computer>:<factory folder>/.greenware/secret .greenware/secret && chmod 600 .greenware/secret
Don't paste it into a chat or an email, and don't commit it: whoever has it can forge an approval.`;
}

/**
 * What to say about an engine-signed record that doesn't verify. A factory with no secret at all is a different,
 * recoverable state from a hand edit, and a caller must not report it as one.
 */
export function unverifiedRecordProblem(root: string, file: string): string {
  return hasFactorySecret(root) ? `${file} failed signature verification (edited by hand?)` : `${file} can't be verified: ${secretHint(root)}`;
}

/** Whether any play is here, readable or not. A folder that can't be listed throws: "no plays" is never a guess. */
function holdsPlays(root: string): boolean {
  const folders = (dir: string): string[] => {
    try {
      return readdirSync(dir).filter((x) => !x.startsWith("."));
    } catch (e) {
      if (["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "")) return [];
      throw e;
    }
  };
  const plays = join(root, "plays");
  return folders(plays).some((client) => folders(join(plays, client)).some((id) => isThere(join(plays, client, id, "state.json"))));
}

/**
 * The signing key, made here only in a factory that holds no plays. With plays and no key, a new one would make every
 * record look forged and hide that the real one is on another computer, so it refuses. `undone` says what the caller
 * didn't do. Call it before the first write of anything that will be signed.
 */
export function ensureSigningKey(root: string, undone?: string): Buffer {
  const have = readFactorySecret(root);
  if (have) return have;
  const path = secretPath(root);
  const before = readFactorySecret(root);
  if (before) return before;
  const no = undone ? `${undone}: ` : "";
  const plays = holdsPlays(root);
  let signed: string | null = null;
  if (!plays && !isThere(path)) {
    try {
      signed = signedFile(root);
    } catch (e) {
      throw new FactoryError(`${no}the factory's signing secret (.greenware/secret) is missing, and gw couldn't check whether anything here was signed with it (${(e as Error).message}), so it made no new one. Make that readable, then run the command again`);
    }
  }
  // Another gw may have made the key, and its first play, since the last read: look for the file, then read it again, in
  // that order, so a key that lands in between is used and never called damaged.
  const there = isThere(path);
  const since = readFactorySecret(root);
  if (since) return since;
  if (plays || signed || there) throw new FactoryError(`${no}${secretHelp(root, signed)}`);
  mkdirSync(dirname(path), { recursive: true });
  // Written whole beside it, then linked into place: the link fails when another process got there first, and nobody
  // can read half a key. Both processes then sign with the one that is there.
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, randomBytes(32).toString("hex"));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(tmp, path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  } finally {
    rmSync(tmp, { force: true });
  }
  const key = readFactorySecret(root);
  if (!key) throw new FactoryError(secretHelp(root));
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
  const mac = createHmac("sha256", ensureSigningKey(root)).update(canonical(body)).digest("hex");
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
  if (!hash) throw new FactoryError(`can't record a fingerprint: ${secretHint(root)}`);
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
