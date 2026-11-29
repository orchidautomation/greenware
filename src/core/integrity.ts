import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Integrity for engine-owned records that live inside a play folder (state.json, approvals, snapshot.json).
 * Stage agents can write files in their play folder, so the engine signs what it owns with a per-factory
 * secret kept outside every play folder (and denied to agents). A record without a valid signature was
 * written by something other than the engine and is refused.
 */

const cache = new Map<string, Buffer>();

/** Whether this factory has its signing secret yet; unlike `factorySecret`, asking never makes one. */
export function hasFactorySecret(root: string): boolean {
  return cache.has(root) || existsSync(join(root, ".greenware", "secret"));
}

export const MISSING_SECRET_HINT =
  "its signing secret (.greenware/secret) is missing. The secret is gitignored, so a factory moved through git doesn't carry it: copy the original .greenware/secret over from the machine that ran these plays, by a secure channel and never through git";

export function factorySecret(root: string): Buffer {
  const hit = cache.get(root);
  if (hit) return hit;
  const path = join(root, ".greenware", "secret");
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, randomBytes(32).toString("hex"), { mode: 0o600 });
  }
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

export function verifyRecord(root: string, record: Record<string, unknown>): boolean {
  const { mac, ...body } = record;
  if (typeof mac !== "string" || mac.length !== 64) return false;
  const expected = createHmac("sha256", factorySecret(root)).update(canonical(body)).digest();
  const got = Buffer.from(mac, "hex");
  return got.length === expected.length && timingSafeEqual(got, expected);
}
