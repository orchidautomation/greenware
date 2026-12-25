/**
 * Private data git already has (ORCHID-765): an ignore line doesn't take out a file that is tracked. `gw doctor` names
 * the files and `gw doctor --fix` takes the data out of event logs an older gw wrote. Neither touches git's history.
 */
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FACTORY_GITIGNORE, type Factory } from "../core/factory.ts";
import { writeAtomic } from "../core/fsutil.ts";
import { PlayBusyError, withPlayLease } from "../core/lease.ts";
import type { PlayRef } from "../core/play.ts";
import { printable } from "../core/printable.ts";
import { hideCredentials, hideEvent, hidePrivate } from "../core/private-data.ts";
import { decided, git } from "./git-asked.ts";

export interface PrivateFile {
  path: string;
  why: "login" | "a key" | "client data" | "people's contacts";
}

const LOG = /^plays\/([^/]+)\/([^/]+)\/events\.jsonl$/;
/** Larger files are data, not something a person or a stage wrote to be read. */
const READ_MAX = 4 * 1024 * 1024;
const LOG_MAX = 256 * 1024 * 1024;
/** One address is a contact someone wrote down; this many is a list. */
const A_LIST = 5;

/** A tracked file's text as it is on disk: what the next commit would hold. Null when it isn't there or isn't text. */
function textOf(path: string, max = READ_MAX): string | null {
  try {
    if (statSync(path).size > max) return null;
    const text = readFileSync(path, "utf8");
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
}

/** The files git tracks that hold a login, a key, client data or a list of people, and the event logs written before gw hid any. */
export function privateFiles(f: Factory, loginFolders: readonly string[]): { files: PrivateFile[]; logs: string[]; key: boolean } {
  const tracked = git(f.root, ["ls-files", "-z"])?.split("\0").filter(Boolean) ?? [];
  if (!tracked.length) return { files: [], logs: [], key: false };
  const ignored = matchesIgnores(tracked);
  const isLogin = (path: string) => /^clients\/[^/]+\/(?:\.clay[^/]*|clay-login)\//.test(path) || path === ".greenware/secret" || loginFolders.some((dir) => path.startsWith(`${dir}/`));
  const files: PrivateFile[] = [];
  const logs: string[] = [];
  let key = false;
  for (const path of tracked) {
    if (isLogin(path)) {
      files.push({ path, why: "login" });
      continue;
    }
    if (ignored.has(path)) {
      files.push({ path, why: "client data" });
      continue;
    }
    if (!/^(?:clients|plays|blueprints)\/|^[^/]+$/.test(path)) continue;
    const text = textOf(join(f.root, path), LOG.test(path) ? LOG_MAX : READ_MAX);
    if (text === null) continue;
    const holdsKey = hideCredentials(text) !== text;
    key ||= holdsKey;
    if (LOG.test(path)) {
      if (cleanLog(text) !== text) logs.push(path);
    } else if (holdsKey) files.push({ path, why: "a key" });
    else if (path.startsWith("plays/") && new Set(text.match(/[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,5}/g)).size >= A_LIST) files.push({ path, why: "people's contacts" });
  }
  return { files, logs, key };
}

/** Which of these a new factory's .gitignore keeps out, except half-written files, which hold nothing of their own. */
function matchesIgnores(paths: string[]): Set<string> {
  const scratch = mkdtempSync(join(tmpdir(), "gw-tracked-"));
  try {
    if (git(scratch, ["init", "-q"]) === null) return new Set();
    writeFileSync(join(scratch, ".gitignore"), FACTORY_GITIGNORE);
    const rules = decided(scratch, paths);
    return new Set(paths.filter((p) => {
      const pattern = rules?.get(p)?.pattern;
      return pattern !== undefined && !pattern.startsWith("!") && pattern !== "*.tmp" && pattern !== "prereqs/";
    }));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** An event log as gw writes it now. A line that isn't an event is kept as text, without private data. */
function cleanLog(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      if (!line.trim()) return line;
      try {
        const ev = JSON.parse(line) as { type?: unknown; data?: unknown };
        if (typeof ev.type !== "string" || !ev.data || typeof ev.data !== "object" || Array.isArray(ev.data)) return hidePrivate(line);
        const data = hideEvent(ev.type, ev.data as Record<string, unknown>);
        return JSON.stringify(data) === JSON.stringify(ev.data) ? line : JSON.stringify({ ...ev, data });
      } catch {
        return hidePrivate(line);
      }
    })
    .join("\n");
}

/** Takes private data out of the event logs git tracks, each as the only process changing its play. One line for a person per outcome. */
export function hideOldLogs(f: Factory): string[] {
  const done: string[] = [];
  const lines: string[] = [];
  for (const path of git(f.root, ["ls-files", "-z", "--", "plays"])?.split("\0").filter((p) => LOG.test(p)) ?? []) {
    const [, client, id] = LOG.exec(path)!;
    const file = join(f.root, path);
    const before = textOf(file, LOG_MAX);
    if (before === null || cleanLog(before) === before) continue;
    try {
      withPlayLease(f, { client, id } as PlayRef, () => writeAtomic(file, cleanLog(readFileSync(file, "utf8"))));
      done.push(path);
    } catch (e) {
      if (!(e instanceof PlayBusyError)) throw e;
      lines.push(`· ${printable(path)} is in use by a running play; run gw doctor --fix again when it stops`);
    }
  }
  if (done.length) lines.unshift(`✓ Took private data out of ${done.length === 1 ? "an event log" : `${done.length} event logs`} an older gw wrote: ${done.map(printable).join(", ")}. Commit ${done.length === 1 ? "it" : "them"}; what git already recorded stays in its history`);
  return lines;
}
