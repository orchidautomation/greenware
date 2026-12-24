/**
 * The .gitignore lines a factory made by an older gw lacks (ORCHID-757): `gw doctor` names them, and `gw doctor --fix`
 * adds them. Only lines are added; nothing a person wrote in the file is changed.
 */
import { addMissingIgnores, type Factory, missingIgnores } from "../core/factory.ts";
import type { Check } from "./doctor.ts";

/** A note, not a failure: a factory that isn't in git leaks nothing. Null when no line is missing. */
export function ignoreLinesCheck(f: Factory): Check | null {
  const missing = missingIgnores(f.root);
  if (!missing.length) return null;
  return {
    name: "factory .gitignore",
    ok: null,
    detail: `git would commit files that hold client data or logins, because ${missing.length === 1 ? "a line is" : `${missing.length} lines are`} missing: ${missing.join(", ")}`,
    fix: "gw doctor --fix adds the missing lines at the end and changes nothing else",
  };
}

/** What `gw doctor --fix` did about it, for a person. Null when there was nothing to add. */
export function ignoreLinesFixed(root: string): string | null {
  const added = addMissingIgnores(root);
  if (!added.length) return null;
  return `✓ Added ${added.length} line${added.length === 1 ? "" : "s"} to .gitignore: ${added.join(", ")} (a file git already tracks stays in it until you run git rm --cached on it)`;
}
