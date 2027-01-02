import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * What one stage may touch. The caller builds it from the stage policy; the tools only enforce it.
 *
 * Both checks get a real path (links resolved, the name's case as it is on disk) and are asked about files and
 * folders, including ones that don't exist yet. A check must answer true for everything inside a denied folder, and
 * must compare names without case: on macOS a new `State.json` is the same file as `state.json`.
 */
export interface StageAccess {
  /** The play folder: relative paths resolve here, and it is the only folder a stage may write in. */
  root: string;
  /** Folders a stage may read: the play, its context snapshot, knowledge, blueprints. One that doesn't exist is left out. */
  readable: readonly string[];
  denyRead(realPath: string): boolean;
  denyWrite(realPath: string): boolean;
}

/** A tool's "no", worded for the agent that asked. Tools return it as text; it never leaves them as an exception. */
export class Refusal extends Error {}

/** A path that passed every check. */
export interface Located {
  /** The real path to act on. */
  path: string;
  /** How to name it to the agent: relative inside the play folder, absolute elsewhere. Every tool accepts it back. */
  name: string;
  kind: "file" | "folder" | "missing";
}

interface Folder {
  /** The spellings an absolute path may start with: as the caller wrote it, and resolved. */
  spellings: string[];
  real: string;
}

function inside(folder: string, path: string): boolean {
  const rel = relative(folder, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Turns the paths an agent writes into real paths it may use. Every file tool goes through `locate`, so the rules are
 * stated once: no `..`, nothing outside the allowed folders, no symbolic link anywhere below them, then the policy.
 *
 * Known limit: another process could swap a folder for a link between this check and the read or write that follows.
 * A stage has no tool that creates links, so it can't do that itself.
 */
export class StagePaths {
  private readonly root: Folder;
  private readonly readable: Folder[];

  constructor(private readonly access: StageAccess) {
    const folder = (path: string): Folder => {
      const real = realpathSync.native(path);
      return { spellings: [...new Set([resolve(path), real])], real };
    };
    this.root = folder(access.root);
    this.readable = access.readable.flatMap((path) => {
      try {
        return [folder(path)];
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw e;
      }
    });
  }

  /** The play folder's real path. */
  get rootPath(): string {
    return this.root.real;
  }

  name(realPath: string): string {
    return inside(this.root.real, realPath) ? relative(this.root.real, realPath) || "." : realPath;
  }

  mayRead(realPath: string): boolean {
    return !this.access.denyRead(realPath);
  }

  locate(asked: string, use: "read" | "write"): Located {
    const shown = JSON.stringify(asked);
    if (!asked || asked.includes("\0")) throw new Refusal(`${shown} is not a file path.`);
    if (asked.split(/[\\/]/).includes("..")) throw new Refusal(`Refused: ${shown} uses "..". Write the path from the play folder, or as an absolute path.`);

    const wanted = resolve(this.root.real, asked);
    // The most specific allowed folder that holds the path.
    let base: { folder: Folder; spelling: string } | undefined;
    for (const folder of use === "write" ? [this.root] : this.readable) {
      for (const spelling of folder.spellings) {
        if (inside(spelling, wanted) && (!base || spelling.length > base.spelling.length)) base = { folder, spelling };
      }
    }
    if (!base) {
      throw new Refusal(use === "write" ? `Refused: ${shown} is outside the play folder, the only place this stage may write.` : `Refused: ${shown} is outside the folders this stage may read.`);
    }

    // Walk down from the allowed folder, so a link is seen as a link and never followed.
    let path = base.folder.real;
    let existing = path;
    let kind: Located["kind"] = "folder";
    for (const part of relative(base.spelling, wanted).split(sep).filter(Boolean)) {
      path = join(path, part);
      if (kind === "missing") continue;
      if (kind === "file") throw new Refusal(`${shown} goes through a file as if it were a folder.`);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat) {
        kind = "missing";
        continue;
      }
      if (stat.isSymbolicLink()) throw new Refusal(`Refused: ${shown} goes through a symbolic link.`);
      if (!stat.isDirectory() && !stat.isFile()) throw new Refusal(`Refused: ${shown} is not a regular file or folder.`);
      kind = stat.isDirectory() ? "folder" : "file";
      existing = path;
    }
    // The nearest part that exists, spelled as the disk spells it, plus whatever is still to be created.
    const real = join(realpathSync.native(existing), relative(existing, path));
    if (!inside(base.folder.real, real)) throw new Refusal(`Refused: ${shown} goes through a symbolic link.`);
    if (use === "read" ? this.access.denyRead(real) : this.access.denyWrite(real)) throw new Refusal(`Refused: this stage may not ${use} ${shown}.`);
    return { path: real, name: this.name(real), kind };
  }
}

/** True when nothing on the way to `path` has become a link since it was checked. */
export function stillReal(path: string): boolean {
  return join(realpathSync.native(dirname(path)), path.slice(dirname(path).length)) === path && !lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink();
}
