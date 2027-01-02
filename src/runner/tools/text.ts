import { randomUUID } from "node:crypto";
import { accessSync, closeSync, constants, fchmodSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Refusal, stillReal } from "./access.ts";

/** The most text one tool call returns. */
export const MAX_OUTPUT = 100_000;
/** The largest file the tools open. */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;

/** The first `max` characters, never ending on half of a surrogate pair. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** Reads a checked path as text. Refuses links, special files, files over the limit, and anything that isn't UTF-8 text. */
export function readTextFile(path: string, name: string): string {
  if (!stillReal(path)) throw new Refusal(`Refused: ${name} goes through a symbolic link.`);
  // O_NONBLOCK: opening a pipe someone left in the folder must not wait for a writer.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Refusal(`${name} is not a regular file.`);
    if (stat.size > MAX_FILE_BYTES) throw new Refusal(`${name} is too large to open (${Math.ceil(stat.size / 1024 / 1024)} MB; the limit is ${MAX_FILE_BYTES / 1024 / 1024} MB).`);
    const bytes = readFileSync(fd);
    if (bytes.includes(0)) throw new Refusal(`${name} is a binary file, not text.`);
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw new Refusal(`${name} is not UTF-8 text.`);
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * Replaces a checked path in one step: a new temporary file beside it, then a rename. It is synchronous, so a cancel
 * lands before or after it, never in the middle. Unlike fsutil's writeAtomic it refuses to reuse an existing temporary
 * file, removes its own when the write fails, and keeps the file's permissions.
 */
export function writeTextFile(path: string, name: string, content: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  if (!stillReal(path)) throw new Refusal(`Refused: ${name} goes through a symbolic link.`);
  const before = statSync(path, { throwIfNoEntry: false });
  // A rename ignores the file's own permissions, so a read-only file is checked here.
  if (before) accessSync(path, constants.W_OK);
  const temporary = join(dir, `.gw-write-${randomUUID()}.tmp`);
  const fd = openSync(temporary, "wx");
  try {
    try {
      if (before) fchmodSync(fd, before.mode & 0o777);
      writeFileSync(fd, content);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  } catch (e) {
    rmSync(temporary, { force: true });
    throw e;
  }
}
