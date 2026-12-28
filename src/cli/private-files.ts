/**
 * Private data git already has (ORCHID-765): an ignore line doesn't take out a file that is tracked. `gw doctor` names
 * the files and `gw doctor --fix` takes the data out of event logs an older gw wrote. Neither touches git's history.
 */
import { appendFileSync, closeSync, fstatSync, mkdtempSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FACTORY_GITIGNORE, type Factory } from "../core/factory.ts";
import { PlayBusyError, withPlayLease } from "../core/lease.ts";
import type { PlayRef } from "../core/play.ts";
import { printable } from "../core/printable.ts";
import { hideFilter, namesLeftOut } from "../core/kept-filter.ts";
import { GENERATED_VALUE, hexBesideService, hideClay, hideCredentials, hideEvent, hideKeys, hidePeople, hidePrivate } from "../core/private-data.ts";
import { decided, git } from "./git-asked.ts";

export interface PrivateFile {
  path: string;
  why: "login" | "a key" | "client data" | "people's contacts" | "a list of companies";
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

/** Files gw writes that say a company's domain and are no list of the client's. */
const NOT_LISTS = /^clients\/[^/]+\/(?:workspace|resources|functions|audience-recipes|standards)\.json$/;

const listed = (text: string, rule: RegExp) => {
  const seen = new Set<string>();
  for (const m of text.matchAll(rule)) if (seen.add(m[0].toLowerCase()).size >= A_LIST) return true;
  return false;
};

/**
 * The files that say which people a play reaches and leaves out. The plan has to hold them exactly, and an older gw
 * wrote them in the others too, so they are named for the person to know, and git keeps them.
 */
const CAN_NAME_PEOPLE = /^(?:plays\/[^/]+\/[^/]+\/(?:setup\.json|prereqs\.json|audiences\.json|plan\.md|spec\.md|contract\.json|golive\.md|research\.md|published\.json|segment\.json|search\.json)|clients\/[^/]+\/(?:(?:workspace|audience-recipes)\.json|audience-map\.(?:json|md)))$/;

/** A condition as research.md says it: `email NotEqual "…"`, `domain NotContain ["…","…"]`. */
const SAID_CONDITION = /([\w.=]{1,120}) ((?:Not|DoesNot|Exclud)\w{0,40}) (\[[^[\]\n]{0,100000}\]|"(?:[^"\\\n]|\\.){0,2000}")/g;

/** The count and search queries in a file: `query`, or `dsl` in a recipe. */
const queriesIn = (value: unknown): string[] =>
  !value || typeof value !== "object" ? [] : Object.entries(value).flatMap(([k, v]) => (typeof v === "string" ? (k === "query" || k === "dsl" ? [v] : []) : queriesIn(v)));

/** Whether one of those files names anyone: a person's address or number, or a company a filter leaves out. */
function namesPeople(path: string, text: string): boolean {
  if (!CAN_NAME_PEOPLE.test(path)) return false;
  if (hidePeople(text) !== text) return true;
  try {
    if (path.endsWith(".json")) {
      const value: unknown = JSON.parse(text);
      return hideFilter(value) !== value || queriesIn(value).some(namesLeftOut);
    }
  } catch {
    // Read as text, below.
  }
  if (namesLeftOut(text)) return true;
  return [...text.matchAll(SAID_CONDITION)].some(([, key, operator, said]) => {
    try {
      const condition = { key, operator, value: JSON.parse(said!) as unknown };
      return hideFilter(condition) !== condition;
    } catch {
      return false;
    }
  });
}

/** What Greenware, its stages and a person write about a client. Elsewhere a long generated value is as often a lock file's. */
const OURS = /^(?:plays|clients)\//;
/** The names Greenware's own records give a hash, and one hash, plain or keyed. */
const HASH_FIELD = /(?:^mac|[a-z]Macs?|(?:^|[a-z_])[hH]ash(?:es)?)$/;
const HASH = /^(?:keyed:)?[0-9a-f]{64}$/;
/** In a play's own signed records: what a person was shown by its hash (`shown`), the ledger's (`ledger.sha`) and the files Plan wrote (`planAsks.wrote`). */
const RECORD = /^plays\/[^/]+\/[^/]+\/(?:state\.json|approvals\/[^/]+\.json)$/;
const RECORD_FIELD = /^(?:sha|shown|wrote)$/;

/** A record without gw's own hashes, which are generated and open nothing: `triggerHashes`, `artifactHash`, `mac`. The same object when it has none. */
function withoutHashes(value: unknown, record = false): unknown {
  if (Array.isArray(value)) {
    const next = value.map((v) => withoutHashes(v, record));
    return next.every((v, i) => v === value[i]) ? value : next;
  }
  if (!value || typeof value !== "object") return value;
  const all = (v: unknown): boolean => (typeof v === "string" ? HASH.test(v) : !!v && typeof v === "object" && Object.values(v).every(all));
  const entries = Object.entries(value);
  // A play's own record may say in words, beside the hashes, what it has none for: only the hashes go.
  const own = (v: unknown): unknown => (Array.isArray(v) ? v.filter((x) => !all(x)) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([, x]) => !all(x))) : all(v) ? "" : v);
  const next = entries.filter(([k, v]) => !(HASH_FIELD.test(k) && all(v))).map(([k, v]) => [k, withoutHashes(record && RECORD_FIELD.test(k) ? own(v) : v, record)] as const);
  return next.length === entries.length && next.every(([, v], i) => v === entries[i]![1]) ? value : Object.fromEntries(next);
}

/** What a file anywhere in the factory holds that git shouldn't have, or null. */
function holdsPrivate(path: string, text: string): Exclude<PrivateFile["why"], "login" | "client data"> | null {
  const key = holdsKey(path, text);
  if (key === "a key") return key;
  // The plan holds the people it was approved with, however many. research.md is prose: a list pasted there is a list.
  if (CAN_NAME_PEOPLE.test(path) && !path.endsWith("/research.md")) return null;
  if (listed(text, /[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,5}/g)) return "people's contacts";
  if (/\.(?:json|jsonl|txt|bak)$/i.test(path) && !path.startsWith("plays/") && !NOT_LISTS.test(path) && listed(text, /"(?:[a-z_]{0,20}domain|website|linkedin(?:_?url)?)"\s{0,4}:\s{0,4}"[^"\n]{4,200}"/gi)) return "a list of companies";
  return null;
}

/** Whether what hiding took out of a text was known by its name or its format, and not only by how it looks. */
function knownKey(was: string, hidden: string): boolean {
  const marks = (text: string) => (text.match(/\[hidden-by-greenware: [^\],]{1,80}/g) ?? []).filter((m) => !m.endsWith(GENERATED_VALUE.replace(/^an? /, ""))).length;
  return marks(hidden) > marks(was);
}

/** `a key` by its name or its format; `generated` for a value that only looks like one, which is as often a sheet's or a list's id. */
function holdsKey(path: string, text: string): "a key" | "generated" | null {
  let read = text;
  let value: unknown;
  if (/\.json$/i.test(path)) {
    try {
      const whole: unknown = JSON.parse(text);
      value = OURS.test(path) ? withoutHashes(whole, RECORD.test(path)) : whole;
      if (value !== whole) read = JSON.stringify(value);
    } catch {
      // Not JSON after all: read as text.
    }
  }
  if (hideCredentials(read) !== read) return "a key";
  // In JSON a key with no shape of its own is known by the setting it stands in.
  const hidden = value !== undefined ? JSON.stringify(hideClay(value)) : OURS.test(path) ? hideKeys(read) : read;
  const before = value !== undefined ? JSON.stringify(value) : read;
  if (hidden === before) return value === undefined && OURS.test(path) && hexBesideService(read) ? "generated" : null;
  return knownKey(before, hidden) ? "a key" : OURS.test(path) ? "generated" : null;
}

/** Folders of code and tools a factory's repository may hold too. */
const NOT_THE_FACTORYS = /(?:^|\/)(?:node_modules|dist|vendor|\.venv|\.git)\//;

/**
 * The files git tracks (`files`), or would take with `git add -A` (`waiting`), that hold a login, a key, client data or
 * a list of people or companies, the event logs written before gw hid any, and the plays' own files that name people.
 */
export function privateFiles(f: Factory, loginFolders: readonly string[]): { files: PrivateFile[]; waiting: PrivateFile[]; logs: string[]; keys: string[]; generated: string[]; people: string[] } {
  const list = (...args: string[]) => git(f.root, ["ls-files", "-z", ...args])?.split("\0").filter(Boolean) ?? [];
  const tracked = list();
  const ignored = matchesIgnores(tracked);
  const isLogin = (path: string) => /^clients\/[^/]+\/(?:\.clay[^/]*|clay-login)\//.test(path) || path === ".greenware/secret" || loginFolders.some((dir) => path.startsWith(`${dir}/`));
  const files: PrivateFile[] = [];
  const waiting: PrivateFile[] = [];
  const logs: string[] = [];
  const generated: string[] = [];
  const people: string[] = [];
  const keys: string[] = [];
  for (const path of tracked) {
    if (isLogin(path)) {
      files.push({ path, why: "login" });
      continue;
    }
    if (ignored.has(path)) {
      files.push({ path, why: "client data" });
      const text = NOT_THE_FACTORYS.test(path) ? null : textOf(join(f.root, path));
      if (text !== null && holdsPrivate(path, text) === "a key") keys.push(path);
      continue;
    }
    if (NOT_THE_FACTORYS.test(path)) continue;
    const text = textOf(join(f.root, path), LOG.test(path) ? LOG_MAX : READ_MAX);
    if (text === null) continue;
    if (LOG.test(path)) {
      if (hideCredentials(text) !== text) keys.push(path);
      if (cleanLog(text).text !== text) logs.push(path);
      continue;
    }
    const why = holdsPrivate(path, text);
    if (why === "a key") keys.push(path);
    if (why) files.push({ path, why });
    else if (namesPeople(path, text)) people.push(path);
    if (why !== "a key" && holdsKey(path, text) === "generated") generated.push(path);
  }
  // New since the last commit. gw cleans what it writes, so these are files a person or a stage put there.
  for (const path of list("--others", "--exclude-standard")) {
    if (isLogin(path) || LOG.test(path) || NOT_THE_FACTORYS.test(path)) continue;
    const text = textOf(join(f.root, path));
    const why = text === null ? null : holdsPrivate(path, text);
    if (why === "a key") keys.push(path);
    if (why) waiting.push({ path, why });
    else if (text !== null && namesPeople(path, text)) people.push(path);
    if (text !== null && why !== "a key" && holdsKey(path, text) === "generated") generated.push(path);
  }
  return { files, waiting, logs, keys, generated, people };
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

/** An event log as gw writes it now, with how many lines changed and what was taken out of them. A line that isn't an event is kept as text, without private data. */
function cleanLog(text: string): { text: string; lines: number; kinds: Set<string> } {
  let lines = 0;
  const kinds = new Set<string>();
  const clean = (line: string): string => {
    if (!line.trim()) return line;
    try {
      const ev = JSON.parse(line) as { type?: unknown; data?: unknown };
      if (typeof ev.type !== "string" || !ev.data || typeof ev.data !== "object" || Array.isArray(ev.data)) return hidePrivate(line);
      const data = hideEvent(ev.type, ev.data as Record<string, unknown>);
      return JSON.stringify(data) === JSON.stringify(ev.data) ? line : JSON.stringify({ ...ev, data });
    } catch {
      return hidePrivate(line);
    }
  };
  const out = text.split("\n").map((line) => {
    const next = clean(line);
    if (next === line) return line;
    lines++;
    for (const m of next.matchAll(/\[hidden-by-greenware: ([^\],]{1,80})/g)) kinds.add(m[1]!.replace(/^\d+ characters of .*/, "what was written to files").replace(/^an? /, ""));
    return next;
  });
  return { text: out.join("\n"), lines, kinds };
}

const LINE_END = 10;
/** How long the replaced file is watched for a line another process was still writing. */
const QUIET = 10;
const QUIET_MS = 20;

/**
 * Replaces an event log with its clean copy. Any gw command may append to it meanwhile, by its path: what arrives before
 * the copy takes its place goes into the copy, and what a process had already opened the old file for is moved over
 * after. Null when there was nothing to take out.
 */
function rewriteLog(file: string): { lines: number; kinds: Set<string> } | null {
  const fd = openSync(file, "r");
  const tmp = `${file}.${process.pid}.tmp`;
  let done = 0;
  const total = { lines: 0, kinds: new Set<string>() };
  /** The complete lines appended since the last look, clean. At the end, also one that was never finished. */
  const more = (last = false): string => {
    const size = fstatSync(fd).size;
    if (size <= done) return "";
    const bytes = Buffer.alloc(size - done);
    const read = readSync(fd, bytes, 0, bytes.length, done);
    const end = last ? read : bytes.lastIndexOf(LINE_END, read - 1) + 1;
    if (!end) return "";
    done += end;
    const c = cleanLog(bytes.toString("utf8", 0, end));
    total.lines += c.lines;
    for (const kind of c.kinds) total.kinds.add(kind);
    return c.text;
  };
  try {
    writeFileSync(tmp, more(), { mode: fstatSync(fd).mode });
    for (let text = more(); text; text = more()) appendFileSync(tmp, text);
    if (!total.lines && cleanLog(readFileSync(file, "utf8")).lines === 0) {
      rmSync(tmp);
      return null;
    }
    renameSync(tmp, file);
    for (let quiet = 0; quiet < QUIET; quiet++) {
      const text = more();
      if (text) {
        appendFileSync(file, text);
        quiet = -1;
      } else Bun.sleepSync(QUIET_MS);
    }
    const cut = more(true);
    if (cut) appendFileSync(file, cut);
    return total;
  } finally {
    closeSync(fd);
    rmSync(tmp, { force: true });
  }
}

/** Takes private data out of the event logs git tracks, each as the only process running its play. One line for a person per outcome. */
export function hideOldLogs(f: Factory): string[] {
  const lines: string[] = [];
  let cleaned = 0;
  for (const path of git(f.root, ["ls-files", "-z", "--", "plays"])?.split("\0").filter((p) => LOG.test(p)) ?? []) {
    const [, client, id] = LOG.exec(path)!;
    const file = join(f.root, path);
    const before = textOf(file, LOG_MAX);
    if (before === null || !cleanLog(before).lines) continue;
    try {
      const done = withPlayLease(f, { client, id } as PlayRef, () => rewriteLog(file));
      if (!done) continue;
      cleaned++;
      lines.push(`✓ Took private data out of ${done.lines} ${done.lines === 1 ? "line" : "lines"} of ${printable(path)}: ${[...done.kinds].sort().join(", ")}. Every line is still there`);
    } catch (e) {
      if (!(e instanceof PlayBusyError)) throw e;
      lines.push(`· ${printable(path)} is in use by a running play; run gw doctor --fix again when it stops`);
    }
  }
  if (cleaned) lines.push(`  Commit ${cleaned === 1 ? "that event log" : "those event logs"}; what git already recorded stays in its history`);
  return lines;
}
