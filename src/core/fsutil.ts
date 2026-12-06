import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";

/**
 * An error a person can act on: the CLI prints its message as one line, without a stack. Defined here (the
 * lowest module) so file helpers can raise it; src/core/factory.ts re-exports it, which is where callers
 * import it from.
 */
export class FactoryError extends Error {}

/** A mistake in how gw was called or configured from the environment (unknown flag, bad value, mistyped override): exit 2. */
export class UsageError extends FactoryError {
  readonly code = "usage";
}

function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      // Two swapped letters (`jsno` → `json`) count as one edit.
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
    }
  }
  return d[a.length]![b.length]!;
}

/** The candidate closest to a typo (`commnet` → `comment`), or null when nothing is close. */
export function closest(typed: string, candidates: readonly string[]): string | null {
  let best: { name: string; d: number } | null = null;
  for (const name of candidates) {
    const d = distance(typed, name);
    if (d <= Math.max(1, Math.floor(name.length / 3)) && (!best || d < best.d)) best = { name, d };
  }
  return best?.name ?? null;
}

/** zod issues as one line: "path.to.field: message; other: message". */
export function zodIssues(e: z.ZodError): string {
  return e.issues
    .slice(0, 5)
    .map((i) => `${i.path.join(".") || "(top level)"}: ${i.message}`)
    .join("; ");
}

/** The FactoryError for a file that failed to parse or validate, naming the file and the fix. */
export function badFileError(path: string, e: unknown, fix = "Restore it from git, or move it aside."): FactoryError {
  if (e instanceof FactoryError) return e;
  if (e instanceof z.ZodError) return new FactoryError(`${path} doesn't match its schema (${zodIssues(e)}). ${fix}`);
  const msg = (e as Error)?.message?.split("\n")[0] ?? String(e);
  if (e instanceof SyntaxError) return new FactoryError(`${path} is not valid JSON (${msg}). ${fix}`);
  return new FactoryError(`${path} could not be read (${msg}). ${fix}`);
}

export function nowIso(): string {
  return new Date().toISOString();
}

/** Write a file atomically (temp file + rename) so watchers never see a half-written file. */
export function writeAtomic(path: string, content: string, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, mode === undefined ? undefined : { mode });
  renameSync(tmp, path);
}

export function writeJson(path: string, value: unknown): void {
  writeAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Read and validate a JSON file. A missing file throws the usual ENOENT error (callers check existence);
 * invalid JSON or a schema mismatch throws a FactoryError naming the file.
 */
export function readJson<S extends z.ZodType>(path: string, schema: S, fix?: string): z.infer<S> {
  const text = readFileSync(path, "utf8");
  try {
    return schema.parse(JSON.parse(text));
  } catch (e) {
    throw badFileError(path, e, fix);
  }
}

/** Read and validate a YAML file; a YAML or schema error throws a FactoryError naming the file. */
export function readYaml<S extends z.ZodType>(path: string, schema: S, fix?: string): z.infer<S> {
  const text = readFileSync(path, "utf8");
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (e) {
    const msg = (e as Error).message.split("\n")[0];
    throw new FactoryError(`${path} is not valid YAML (${msg}). ${fix ?? "Fix it by hand, or restore it from git."}`);
  }
  try {
    return schema.parse(raw);
  } catch (e) {
    throw badFileError(path, e, fix ?? "Fix it by hand, or restore it from git.");
  }
}

export function writeYaml(path: string, value: unknown): void {
  writeAtomic(path, stringifyYaml(value));
}

export function appendJsonl(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  // A line cut short by a killed process must not swallow the next record: start a fresh line.
  appendFileSync(path, `${endsMidLine(path) ? "\n" : ""}${JSON.stringify(value)}\n`);
}

function endsMidLine(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    if (size === 0) return false;
    const last = Buffer.alloc(1);
    readSync(fd, last, 0, 1, size - 1);
    return last[0] !== 0x0a;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function readText(path: string): string | null {
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

export function sha256(parts: string[]): string {
  const h = createHash("sha256");
  for (const p of parts) {
    h.update(p);
    h.update("\u0000");
  }
  return h.digest("hex");
}

export function slugify(text: string, max = 40): string {
  const s = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
  return s || "play";
}
