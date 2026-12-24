/** What the disk itself refuses: a folder this user can't open, a full disk. Never read as "nothing there". */
import { accessSync, constants, existsSync, lstatSync, statfsSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** True unless the path really isn't there: one inside a folder this user can't open counts, so it is reported, not dropped. */
export function isThere(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch (e) {
    return !["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "");
  }
}

const quoted = (path: string) => (/^[\w./~@%+=:,-]+$/.test(path) ? path : `'${path.replaceAll("'", `'\\''`)}'`);

const usable = (path: string) => {
  try {
    accessSync(path, statSync(path).isDirectory() ? constants.R_OK | constants.W_OK | constants.X_OK : constants.R_OK | constants.W_OK);
    return true;
  } catch {
    return false;
  }
};

/** The file or folder that refused: the closest one to `path` that is there to look at. */
function refusing(path: string): string {
  let at = resolve(path);
  for (;;) {
    try {
      lstatSync(at);
      return at;
    } catch {
      if (dirname(at) === at) return at;
      at = dirname(at);
    }
  }
}

function freeBytes(path: string): number | null {
  try {
    const s = statfsSync(path);
    return s.bavail * s.bsize;
  } catch {
    return null;
  }
}

/**
 * A full disk, a read-only one or a missing permission, as the folder and what to do about it; null for any other
 * error. `roots` are the folders gw writes to: a full disk's error doesn't say which file it was writing.
 */
export function diskProblem(e: Error, roots: (string | undefined)[]): { code: string; message: string } | null {
  const { code, path, syscall } = e as NodeJS.ErrnoException;
  // A program that can't be started is about that program, not about a folder of gw's.
  if (!code || /spawn/.test(syscall ?? "")) return null;
  if (code === "ENOSPC" || code === "EDQUOT") {
    const there = [...new Set([path && refusing(path), ...roots].filter((x): x is string => Boolean(x) && existsSync(x!)))];
    const full = there.filter((x) => (freeBytes(x) ?? Infinity) < 1024 * 1024);
    const where = path ? refusing(path) : (full.length ? full : there).join(" or ");
    return { code: "disk_full", message: `the disk is full${code === "EDQUOT" ? " (your quota on it is used up)" : ""}: couldn't write in ${where}. Free some space there (df -h shows what's left), then run the command again.` };
  }
  if (code === "EROFS") return { code: "read_only", message: `${path ? refusing(path) : "the folder"} is on a read-only disk, so nothing can be written there. Make it writable, or work from a folder that is, then run the command again.` };
  if ((code !== "EACCES" && code !== "EPERM") || !path) return null;
  const at = refusing(path);
  const parent = dirname(at);
  // Creating or renaming a file is refused by the folder that holds it.
  const what = usable(at) && !usable(parent) ? parent : at;
  const uid = process.getuid?.();
  const mine = uid === undefined || lstatSync(what).uid === uid;
  const fix = mine ? `chmod u+rwX ${quoted(what)}` : `sudo chown -R "$(id -un)" ${quoted(what)}`;
  return { code: "no_permission", message: `no permission to use ${what}${mine ? "" : ", which belongs to another user"}. Give it back to your user (${fix}), then run the command again.` };
}
