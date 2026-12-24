/**
 * The .gitignore lines a factory made by an older gw lacks (ORCHID-757): `gw doctor` names them, and `gw doctor --fix`
 * adds them. Only lines are added; nothing a person wrote in the file is changed.
 */
import { join } from "node:path";
import { diskProblem } from "../core/disk.ts";
import { addMissingIgnores, type Factory, missingIgnores } from "../core/factory.ts";
import type { Check } from "./doctor.ts";

const NAME = "factory .gitignore";

/**
 * A note, not a failure: a factory that isn't in git leaks nothing. Null when no line is missing. A file that can't be
 * read is this check's own failure; doctor's other checks still run.
 */
export function ignoreLinesCheck(f: Factory): Check | null {
  let missing: string[];
  try {
    missing = missingIgnores(f.root);
  } catch (e) {
    const path = join(f.root, ".gitignore");
    const refused = diskProblem(e as Error, [f.root]);
    return {
      name: NAME,
      ok: false,
      detail: refused ? refused.message : `${path} can't be read, so git may commit files that hold client data or logins: ${(e as Error).message}`,
      fix: refused ? "gw doctor   # again, once that is done" : `restore ${path} from git, or move it aside, then run gw doctor --fix`,
    };
  }
  if (!missing.length) return null;
  return {
    name: NAME,
    ok: null,
    detail: `git would commit files that hold client data or logins, because ${missing.length === 1 ? "a line is" : `${missing.length} lines are`} missing: ${missing.join(", ")}`,
    fix: "gw doctor --fix   # adds the missing lines at the end and changes nothing else",
  };
}

/** What `gw doctor --fix` did about it, for a person. Null when there was nothing to add. */
export function ignoreLinesFixed(root: string): string | null {
  const added = addMissingIgnores(root);
  if (!added.length) return null;
  return `✓ Added ${added.length} line${added.length === 1 ? "" : "s"} to .gitignore: ${added.join(", ")} (a file git already tracks stays in it until you run git rm --cached on it)`;
}
