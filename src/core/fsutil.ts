import type { ApprovalStep } from "./setup.ts";
import { createHash } from "node:crypto";
import { accessSync, appendFileSync, closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import { beforeWrite } from "./addresses.ts";
import { printable } from "./printable.ts";

/**
 * An error a person can act on: the CLI prints its message as one line, without a stack. Defined here (the
 * lowest module) so file helpers can raise it; src/core/factory.ts re-exports it, which is where callers
 * import it from.
 */
export class FactoryError extends Error {}

/**
 * An approval refused for want of one more thing from the person. The popup and the board ask `step` and approve again.
 * It stands here because gates.ts and setup.ts both extend it, and import each other.
 */
export class StepNeeded extends FactoryError {
  constructor(message: string, readonly step?: ApprovalStep) {
    super(message);
  }
}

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
  if (e instanceof z.ZodError) return new FactoryError(`${path} doesn't match its schema (${printable(zodIssues(e))}). ${fix}`);
  // The parser quotes the character it stopped at, which a terminal could act on.
  const msg = printable((e as Error)?.message?.split("\n")[0] ?? String(e));
  if (e instanceof SyntaxError) return new FactoryError(`${path} is not valid JSON (${msg}). ${fix}`);
  return new FactoryError(`${path} could not be read (${msg}). ${fix}`);
}

export function nowIso(): string {
  return new Date().toISOString();
}

// An agent may read these, so neither asks for anything to be moved: a person's steps are in the docs. git puts the file back over either one.
// git has every such file but a client's ledger (its folder's .gitignore), so git can't be the way back for that one.
export const neverInGit = (path: string): boolean => /(^|\/)ledger\.jsonl$/.test(path);
const folderInstead = (path: string) => new FactoryError(`${path} is a folder where a file should be. ${neverInGit(path) ? "A" : "Restoring the file from git also deletes everything in that folder, so a"} person has to look in it first.`);
const deadLink = (path: string) => new FactoryError(`${path} is a link to a file that isn't there. ${neverInGit(path) ? "A person has to put that file back." : "Restore the file from git."}`);

/**
 * An ordinary file's text. A folder in its place is an error that names it: the disk's own error doesn't say which file
 * it was. So is a pipe or a device, which opened as usual would keep gw waiting for whoever writes to it.
 */
export function readFile(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const is = fstatSync(fd);
    if (is.isDirectory()) throw folderInstead(path);
    if (!is.isFile()) throw new FactoryError(`${path} isn't an ordinary file, so it can't be read.`);
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** For a view: the file's text, or null when it is gone or can't be read. */
export function readable(path: string): string | null {
  try {
    return readFile(path);
  } catch {
    return null;
  }
}

/** Moves whatever isn't an ordinary file out of the way of one that is about to be written there. Nothing is deleted; the new name, or null. */
export function moveAside(path: string): string | null {
  if (!lstatSync(path, { throwIfNoEntry: false }) || leadsTo(path)?.isFile()) return null;
  const to = `${path}.aside-${Date.now()}`;
  renameSync(path, to);
  return to;
}

/** What a path leads to; undefined for a link whose file is gone, or that leads back to itself. */
function leadsTo(path: string) {
  try {
    return statSync(path, { throwIfNoEntry: false });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ELOOP") return undefined;
    throw e;
  }
}

/** Throws when something is at `path` and it is no file this user can read. Nothing there is fine. */
export function requireReadable(path: string): void {
  const at = lstatSync(path, { throwIfNoEntry: false });
  if (!at) return;
  const file = leadsTo(path);
  if (!file) throw deadLink(path);
  if (file.isDirectory()) throw folderInstead(path);
  accessSync(path, constants.R_OK);
}

let onlyIn: string | null = null;

/** Runs `work` with every write through this module refused unless its file is really inside `folder`, whatever links lead to it. */
export function writesOnlyIn<T>(folder: string, work: () => T): T {
  const before = onlyIn;
  onlyIn = realpathSync(folder);
  try {
    return work();
  } finally {
    onlyIn = before;
  }
}

/** Where a path really is, as far as it exists. Null: a link on the way points to nothing, so writing would make a file nobody can place. */
function placeOf(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    if (lstatSync(path, { throwIfNoEntry: false })) return null;
    const folder = placeOf(dirname(path));
    return folder === null ? null : join(folder, basename(path));
  }
}

function requireInside(path: string): void {
  if (onlyIn === null) return;
  const at = placeOf(path);
  if (at === null || !at.startsWith(onlyIn + sep)) throw new FactoryError(`Not saved: ${path} is outside the copy this was being worked out on. Nothing was written.`);
}

/** Move a file, link or folder as it is, without reading it. The folder it goes to is made when it isn't there. */
export function moveAsIs(from: string, to: string): void {
  requireInside(from);
  requireInside(to);
  mkdirSync(dirname(to), { recursive: true });
  renameSync(from, to);
}

/** Remove a file. */
export function removeFile(path: string): void {
  requireInside(path);
  rmSync(path);
}

/**
 * Write a file atomically (temp file + rename) so watchers never see a half-written file. `durable`: it is on disk before
 * this returns, so a power cut can't leave the file as it was before, or empty.
 */
export function writeAtomic(path: string, content: string, mode?: number, durable = false): void {
  requireInside(path);
  beforeWrite(path, content);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, mode === undefined ? undefined : { mode });
  try {
    if (durable) flush(tmp);
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  if (durable) {
    try {
      flush(dirname(path));
    } catch {
      /* some file systems can't do it for a folder; the file itself is on disk */
    }
  }
}

function flush(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Whether `name` is the temp file a killed `writeAtomic` left while writing the file `of` in the same folder. */
export const isTempOf = (name: string, of: string): boolean => name.startsWith(`${of}.`) && /^\d+\.\d{13}\.tmp$/.test(name.slice(of.length + 1));

export function writeJson(path: string, value: unknown, durable = false): void {
  writeAtomic(path, `${JSON.stringify(value, null, 2)}\n`, undefined, durable);
}

/**
 * Read and validate a JSON file. A missing file throws the usual ENOENT error (callers check existence);
 * invalid JSON or a schema mismatch throws a FactoryError naming the file.
 */
export function readJson<S extends z.ZodType>(path: string, schema: S, fix?: string): z.infer<S> {
  const text = readFile(path);
  try {
    return schema.parse(JSON.parse(text));
  } catch (e) {
    throw badFileError(path, e, fix);
  }
}

/** Read and validate a YAML file; a YAML or schema error throws a FactoryError naming the file. */
export function readYaml<S extends z.ZodType>(path: string, schema: S, fix?: string): z.infer<S> {
  const text = readFile(path);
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
  requireInside(path);
  beforeWrite(path, JSON.stringify(value), true);
  mkdirSync(dirname(path), { recursive: true });
  // Writing through a link whose file is gone would make a new, empty one, and what the old one held would read as nothing.
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) requireReadable(path);
  // A line cut short by a killed process must not swallow the next record: start a fresh line.
  const line = `${endsMidLine(path) ? "\n" : ""}${JSON.stringify(value)}\n`;
  try {
    appendFileSync(path, line);
  } catch (e) {
    requireReadable(path);
    throw Object.assign(e as Error, { path }); // the error itself doesn't say which file
  }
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
  return existsSync(path) ? readFile(path) : null;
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
