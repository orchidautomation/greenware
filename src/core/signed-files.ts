import { type Dirent, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { PLAY_STATE_MARK } from "./factory.ts";

/** Folders that never hold a record gw signed: git's own store, packages, and the clients' Clay logins. */
const NOT_OURS = /^(\.git|node_modules|\.clay.*|clay-login)$/;
const SIGNED = /"mac"\s*:\s*"[0-9a-f]{64}"/i;

/** The first thing `judge` names among this factory's files, the signing key aside. What can't be read throws; what is gone by the time it is read is skipped. */
export function firstFile(root: string, judge: (rel: string, entry: Dirent, path: string) => string | null): string | null {
  const gone = <T>(read: () => T, none: T): T => {
    try {
      return read();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return none;
      throw e;
    }
  };
  const walk = (dir: string): string | null => {
    for (const e of gone(() => readdirSync(dir, { withFileTypes: true }), [])) {
      const path = join(dir, e.name);
      const rel = relative(root, path);
      if (rel === join(".greenware", "secret") || NOT_OURS.test(e.name)) continue;
      const found = e.isDirectory() ? walk(path) : gone(() => judge(rel, e, path), null);
      if (found) return found;
    }
    return null;
  };
  return walk(root);
}

/** A file of this factory that was signed: a play's state (damaged or put aside too), an approval, a client's recipes. */
export function signedFile(root: string): string | null {
  return firstFile(root, (rel, e, path) => (e.isFile() && ((e.name === "state.json" && !rel.startsWith(".greenware/") && isPlayState(rel, path)) || isSigned(e, path)) ? rel : null));
}

/** Many tools keep a state.json. Outside plays/ it is a play's when it says so, which it does at its start, so one cut short still does. */
const isPlayState = (rel: string, path: string) => rel.startsWith("plays/") || readFileSync(path, "utf8").includes(PLAY_STATE_MARK);

export const isSigned = (e: Dirent, path: string) => e.name.endsWith(".json") && SIGNED.test(readFileSync(path, "utf8"));
