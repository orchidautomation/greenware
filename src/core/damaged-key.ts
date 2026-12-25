import { spawnSync } from "node:child_process";
import { existsSync, linkSync, readdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { isThere } from "./disk.ts";
import { COPY_ORIGINAL, ensureSigningKey, hasFactorySecret, isWholeKey, keyText, secretPath } from "./integrity.ts";
import { nowIso } from "./fsutil.ts";
import { refuseInStage } from "./questions.ts";

/** Folders that never hold a record gw signed: git's own store (asked below), packages, and the clients' Clay logins. */
const NOT_OURS = /^(\.git|node_modules|\.clay.*|clay-login)$/;
const PACKED = /\.(zip|tar|tgz|gz|bz2|xz|7z)$/i;
const SIGNED = /"mac"\s*:\s*"[0-9a-f]{64}"/i;

/**
 * The first thing in this factory that the old key may have signed, in words, or null when there is none: a play (whole,
 * damaged or put aside), a signed record, an archive or link nothing here can look into, or a play in git's history.
 * Whatever can't be read throws, so "nothing was signed" is never a guess.
 */
export function signedWork(root: string): string | null {
  const walk = (dir: string): string | null => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, e.name);
      const rel = relative(root, path);
      if (path === secretPath(root) || NOT_OURS.test(e.name)) continue;
      if (e.isDirectory()) {
        const found = walk(path);
        if (found) return found;
      } else if (!e.isFile()) return `${rel} (gw doesn't look behind it)`;
      else if (/^plays\//.test(rel) ? ![".gitkeep", ".DS_Store"].includes(e.name) : e.name === "state.json" && !rel.startsWith(".greenware/")) return rel;
      else if (PACKED.test(e.name)) return `${rel} (it may hold plays)`;
      else if (e.name.endsWith(".json") && SIGNED.test(readFileSync(path, "utf8"))) return rel;
    }
    return null;
  };
  return walk(root) ?? playInHistory(root);
}

/** A play committed on any branch of the git repository this factory is in: checking it out brings back its signatures. */
function playInHistory(root: string): string | null {
  let at = root;
  while (!isThere(join(at, ".git"))) {
    if (dirname(at) === at) return null;
    at = dirname(at);
  }
  const r = spawnSync("git", ["-C", root, "rev-list", "--all", "--max-count=1", "--", ":(glob)plays/*/*/state.json"], { encoding: "utf8", timeout: 30_000 });
  if (r.status !== 0) throw new Error("git couldn't say whether its history holds plays");
  const commit = r.stdout.trim();
  return commit ? `a play in git's history (commit ${commit.slice(0, 8)})` : null;
}

/**
 * `gw doctor --fix`, for a signing key that is there but damaged. Only a person's shell may ask, and only a factory where
 * nothing was signed gets a new key; the damaged file is kept beside it. Returns the line to print, or null when the key
 * is whole or absent (the first play makes an absent one).
 */
export function fixDamagedKey(root: string): string | null {
  const path = secretPath(root);
  const no = (why: string) => `✗ The damaged signing key was left as it is: ${why}`;
  try {
    if (!isThere(path) || hasFactorySecret(root)) return null;
    refuseInStage("Making a new signing key");
    if (isWholeKey(keyText(root) ?? "")) return null;
    const found = signedWork(root);
    if (found) return no(`${found} may have been signed with the original. To run it here, ${COPY_ORIGINAL}`);
    const kept = `${path}.damaged-${nowIso().replace(/[:.]/g, "-")}`;
    renameSync(path, kept);
    // The original may have been copied in since it was read: then that is the key, and it goes back.
    if (!statSync(kept).isDirectory() && isWholeKey(readFileSync(kept, "utf8"))) {
      if (!existsSync(path)) linkSync(kept, path);
      return no("a whole key was put there meanwhile, and gw uses that one");
    }
    ensureSigningKey(root);
    return `✓ Made this factory a new signing key: nothing here was signed with the damaged one, which is kept as ${relative(root, kept)}`;
  } catch (e) {
    return no(e instanceof Error ? e.message : String(e));
  }
}
