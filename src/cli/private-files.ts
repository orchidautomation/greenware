/**
 * Private data git already has (ORCHID-765): an ignore line doesn't take out a file that is tracked. `gw doctor` names
 * the files and `gw doctor --fix` takes the data out of event logs an older gw wrote. Neither touches git's history.
 */
import { appendFileSync, closeSync, fstatSync, mkdtempSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FACTORY_GITIGNORE, type Factory } from "../core/factory.ts";
import { PlayBusyError, withPlayLease } from "../core/lease.ts";
import { sha256 } from "../core/fsutil.ts";
import type { PlayRef } from "../core/play.ts";
import { printable } from "../core/printable.ts";
import { hideFilter, hideQuery } from "../core/kept-filter.ts";
import { GENERATED_VALUE, hexBesideService, HIDDEN_MARK, holdsMarker, hideClay, hideCredentials, hideEvent, hideKeys, hidePeople, hidePrivate } from "../core/private-data.ts";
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

/** A person's name under a name of its own, or under `name` beside something only a person has. */
const PERSON_NAME = /^(?:first_?name|full_?name|person_?name|contact_?name)$/i;
const PERSON_DETAIL = /^(?:(?:work_?|personal_?)?email|phone|mobile|linkedin(?:_?(?:url|profile))?|job_?title|title)$/i;

/** Whether a text lists people by phone number or profile, or (in JSON) by name. One written down is a contact; A_LIST of them is a list. */
function listsPeople(text: string, value: unknown): boolean {
  if (listed(text, /linkedin\.com(?:\/|%2F)(?:in|pub)(?:\/|%2F)[\w%.-]{1,200}/gi)) return true;
  const reached = { email: new Set<string>(), "phone number": new Set<string>() };
  hidePeople(text.replace(/\\u0040/gi, "@"), (kind, said) => reached[kind].add(kind === "email" ? said.toLowerCase() : said.replace(/\D/g, "")));
  if (reached.email.size >= A_LIST || reached["phone number"].size >= A_LIST) return true;
  const names = new Set<string>();
  const look = (v: unknown): void => {
    if (names.size >= A_LIST || !v || typeof v !== "object") return;
    if (!Array.isArray(v)) {
      const said = Object.entries(v).filter((x): x is [string, string] => typeof x[1] === "string" && x[1].trim() !== "");
      const name = said.find(([k]) => PERSON_NAME.test(k)) ?? (said.some(([k]) => PERSON_DETAIL.test(k)) ? said.find(([k]) => /^name$/i.test(k)) : undefined);
      if (name) names.add(JSON.stringify([name[1], said.find(([k]) => /^last_?name$/i.test(k))?.[1]]));
    }
    for (const x of Object.values(v)) look(x);
  };
  look(value);
  return names.size >= A_LIST;
}

/**
 * The files that say which people a play reaches and leaves out. The plan has to hold them exactly, and an older gw
 * wrote them in the others too, so they are named for the person to know, and git keeps them.
 */
const CAN_NAME_PEOPLE = /^(?:plays\/[^/]+\/[^/]+\/(?:setup\.json|prereqs\.json|audiences\.json|plan\.md|spec\.md|contract\.json|golive\.md|research\.md)|clients\/[^/]+\/(?:workspace|audience-recipes)\.json)$/;

/** A condition as research.md says it: `email NotEqual "…"`, `domain NotContain ["…","…"]`. */
const SAID_CONDITION = /([\w.=]{1,120}) ((?:Not|DoesNot|Exclud)\w{0,40}) (\[[^[\]\n]{0,100000}\]|"(?:[^"\\\n]|\\.){0,2000}")/g;

/** Whether one of those files names anyone: a person's address or number, or a company a filter leaves out. */
function namesPeople(path: string, text: string): boolean {
  if (!CAN_NAME_PEOPLE.test(path)) return false;
  if (hidePeople(text) !== text) return true;
  try {
    if (path.endsWith(".json")) {
      const value: unknown = JSON.parse(text);
      return hideFilter(value) !== value;
    }
  } catch {
    // Read as text, below.
  }
  if (hideQuery(text) !== hidePeople(text)) return true;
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

/** What a JSON file says without gw's own hashes, as a value and as text. Null for any other text. */
function ofJson(path: string, text: string): { value: unknown; read: string } | null {
  if (!/\.json$/i.test(path)) return null;
  try {
    const whole: unknown = JSON.parse(text);
    const value = OURS.test(path) ? withoutHashes(whole, RECORD.test(path)) : whole;
    return { value, read: value === whole ? text : JSON.stringify(value) };
  } catch {
    return null; // not JSON after all: read as text
  }
}

/** What a file anywhere in the factory holds that git shouldn't have, or null. */
function holdsPrivate(path: string, text: string): Exclude<PrivateFile["why"], "login" | "client data"> | null {
  if (holdsKey(path, text) === "a key") return "a key";
  // The plan holds the people it was approved with, however many. research.md is prose: a list pasted there is a list.
  if (CAN_NAME_PEOPLE.test(path) && !path.endsWith("/research.md")) return null;
  if (listed(text, /[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,5}/g) || listsPeople(text, ofJson(path, text)?.value)) return "people's contacts";
  if (/\.(?:json|jsonl|txt|bak)$/i.test(path) && !NOT_LISTS.test(path) && listed(text, /"(?:[a-z_]{0,20}domain|website|linkedin(?:_?url)?)"\s{0,4}:\s{0,4}"[^"\n]{4,200}"/gi)) return "a list of companies";
  return null;
}

/** Whether what hiding took out of a text was known by its name or its format, and not only by how it looks. */
function knownKey(was: string, hidden: string): boolean {
  const marks = (text: string) => (text.match(/\[hidden-by-greenware: [^\],]{1,80}/g) ?? []).filter((m) => !m.endsWith(GENERATED_VALUE.replace(/^an? /, ""))).length;
  return marks(hidden) > marks(was);
}

/** `a key` by its name or its format; `generated` for a value that only looks like one, which is as often a sheet's or a list's id. */
function holdsKey(path: string, text: string): "a key" | "generated" | null {
  const json = ofJson(path, text);
  const value = json?.value;
  const read = json?.read ?? text;
  if (hideCredentials(read) !== read) return "a key";
  // In JSON a key with no shape of its own is known by the setting it stands in.
  const hidden = value !== undefined ? JSON.stringify(hideClay(value)) : OURS.test(path) ? hideKeys(read) : read;
  const before = value !== undefined ? JSON.stringify(value) : read;
  if (hidden === before) return value === undefined && OURS.test(path) && hexBesideService(read) ? "generated" : null;
  return knownKey(before, hidden) ? "a key" : OURS.test(path) ? "generated" : null;
}

/** What gw saves in git and is about a play or a client: `OURS`, and the pages of the index. */
const SAVED = /^(?:plays|clients|index)\//;
const A_MARK = new RegExp(`(\\[${HIDDEN_MARK}: [^\\]\\n]{0,160}\\])`);

/**
 * The files about to be saved that hold a value that only looks like a key, each with a hash of every such value. The
 * values themselves go nowhere: the hash is only for naming a file once per value. `files` are as they will be saved.
 */
export function mayHoldKeys(files: readonly { path: string; bytes: Buffer }[]): Record<string, string[]> {
  return Object.fromEntries(files.flatMap(({ path, bytes }): [string, string[]][] => {
    const text = SAVED.test(path) ? wholeText(path, bytes) : null;
    if (text === null) return [];
    const json = ofJson(path, text);
    const before = json ? JSON.stringify(json.value) : text;
    const hidden = json ? JSON.stringify(hideClay(json.value)) : hideKeys(text);
    const values = hidden === before ? [] : takenOut(before, hidden);
    return values.length ? [[path, [...new Set(values.map((v) => sha256([v]).slice(0, 16)))].sort()]] : [];
  }));
}

/** The values that only look like a key, which became marks: what stands between the same words in the text before. */
function takenOut(before: string, hidden: string): string[] {
  const parts = hidden.split(A_MARK); // words, mark, words, mark, … words
  const values: string[] = [];
  let at = parts[0]!.length;
  for (let i = 1; i < parts.length; i += 2) {
    const next = parts[i + 1]!;
    const end = i + 2 === parts.length ? before.length - next.length : before.indexOf(next, at + 1);
    const value = before.slice(at, end < at ? undefined : end);
    if (holdsMarker(parts[i]!, GENERATED_VALUE) || holdsMarker(parts[i]!, GENERATED_VALUE.replace(/^an? /, ""))) if (value !== parts[i]) values.push(value);
    if (end < at) break;
    at = end + next.length;
  }
  return values;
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

/** Takes private data out of the event logs git tracks, or would get when gw saves plays, each as the only process running its play. One line for a person per outcome. */
export function hideOldLogs(f: Factory): string[] {
  const lines: string[] = [];
  let cleaned = 0;
  for (const path of git(f.root, ["ls-files", "-z", "--cached", ...(f.config.saves ? ["--others", "--exclude-standard"] : []), "--", "plays"])?.split("\0").filter((p) => LOG.test(p)) ?? []) {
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
  if (cleaned) lines.push(f.config.saves ? "  To save their plays now: gw save --all" : `  Commit ${cleaned === 1 ? "that event log" : "those event logs"}; what git already recorded stays in its history`);
  return lines;
}

/** Pictures, PDFs, documents and archives. gw writes none, and can't read what is in one. */
const UNREADABLE = /\.(?:png|jpe?g|gif|webp|bmp|tiff?|heic|ico|pdf|rtf|docx?|pptx?|key|pages|odt|ods|odp|zip|gz|tgz|tar|7z|rar|sqlite3?|db|mp[34]|mov|wav|eml|msg|mbox)$/i;
const utf8 = new TextDecoder("utf-8", { fatal: true });

/** A file's text, or null when it isn't all text: another encoding, a PDF under any name, a picture inside a page. */
function wholeText(path: string, bytes: Buffer): string | null {
  if (UNREADABLE.test(path) || bytes.includes(0)) return null;
  try {
    const text = utf8.decode(bytes);
    return /^\s{0,20}(?:%PDF-|\{\\rtf)/.test(text) || /data:[\w.+/-]{1,80};base64,/i.test(text) ? null : text;
  } catch {
    return null;
  }
}

/** Why an event log from an earlier gw isn't ready: `gw doctor --fix` takes the private data out of it, here first. */
export const OLD_LOG = "holds private data that an earlier gw wrote down";

/**
 * The same rules for files gw is about to commit by itself (core/record-git.ts), on the very bytes it will commit.
 * `files` are the ones a factory's .gitignore lets in, as they are; `refused` says which file git shouldn't have, and why.
 */
export function readyToCommit(files: readonly { path: string; bytes: Buffer }[]): { files: { path: string; bytes: Buffer }[]; refused: { path: string; why: string }[] } {
  const ignored = matchesIgnores(files.map((x) => x.path));
  const ready: { path: string; bytes: Buffer }[] = [];
  const refused: { path: string; why: string }[] = [];
  for (const { path, bytes } of files) {
    if (ignored.has(path)) continue;
    if (hideCredentials(path) !== path || hidePeople(path) !== path) {
      refused.push({ path, why: "has a key or a person's contact in its name" });
      continue;
    }
    const log = LOG.test(path);
    if (bytes.length > (log ? LOG_MAX : READ_MAX)) {
      refused.push({ path, why: "is too large to check for private data" });
      continue;
    }
    const text = wholeText(path, bytes);
    if (text === null) {
      refused.push({ path, why: "isn't plain text (a PDF, a picture or a document), so it can't be checked for private data" });
      continue;
    }
    if (log) {
      if (cleanLog(text).text !== text) refused.push({ path, why: OLD_LOG });
      else ready.push({ path, bytes });
      continue;
    }
    const why = holdsPrivate(path, text);
    if (why) refused.push({ path, why: `holds ${why}` });
    else ready.push({ path, bytes });
  }
  return { files: ready, refused };
}
