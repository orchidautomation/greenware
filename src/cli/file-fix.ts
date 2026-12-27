/**
 * How a person gets an unreadable file back, for `gw doctor` (ORCHID-742). Each fix is one that works when followed: the
 * command for who owns the file and where it really is, and no git for a file git never has.
 */
import { accessSync, constants, lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { Factory } from "../core/factory.ts";
import { neverInGit } from "../core/fsutil.ts";
import type { PlayDamage } from "../core/gate-replan.ts";

const quoted = (path: string) => `'${path.replaceAll("'", `'\\''`)}'`;
const AGAIN = "then run gw doctor again";

function linked(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** The first folder or file on the way from the factory's root to `path` that this user can't open. */
function closedAt(root: string, path: string): string {
  let at = root;
  for (const part of relative(root, path).split(sep)) {
    at = join(at, part);
    try {
      accessSync(at, statSync(at).isDirectory() ? constants.R_OK | constants.X_OK : constants.R_OK);
    } catch {
      return at;
    }
  }
  return path;
}

/** The command that opens a file or folder this user has no permission to read: restoring it from git wouldn't help. Null when that isn't what is wrong. */
export function openAgain(f: Factory, d: PlayDamage, folder: string, uid = process.getuid?.()): string | null {
  if (!/no permission to read/.test(d.problem)) return null;
  const file = join(f.root, d.file ?? folder);
  // chmod -R doesn't follow a link, so the file it leads to is named.
  const link = linked(file);
  let at: string;
  try {
    at = link ? realpathSync(file) : closedAt(f.root, file);
    if (uid !== undefined && statSync(at).uid !== uid) return `sudo chown -R "$(id -un)" ${quoted(at)} && chmod -R u+rwX ${quoted(at)}  # another user owns it; ${AGAIN}`;
  } catch {
    return link ? `${d.file} is a link to ${readlinkSync(file)}: give your user permission to read that file and to open the folders it is in, ${AGAIN}` : null;
  }
  return `chmod -R u+rwX ${quoted(link ? at : join(f.root, folder))}  # ${AGAIN}`;
}

/** How to put back a file that is there but no longer reads as one. */
export function putBack(f: Factory, file: string): string {
  if (!neverInGit(file)) return `fix ${file} by hand or restore it from git, ${AGAIN}`;
  // Only a copy helps, and a new, empty file would say that nothing was spent.
  const path = join(f.root, file);
  const at = lstatSync(path, { throwIfNoEntry: false });
  const how = at?.isSymbolicLink()
    ? `${file} is a link to ${readlinkSync(path)}: put that file back, or put a backup of the ledger at ${file} in place of the link`
    : at?.isDirectory()
      ? `look in the folder that stands at ${file}, take it out of there (a backup copied into it isn't read), then put a backup of the ledger at ${file}`
      : `fix ${file} by hand or put a backup of it there`;
  return `${how}. It is never in git, and a new, empty one forgets what this client's plays spent; ${AGAIN}`;
}
