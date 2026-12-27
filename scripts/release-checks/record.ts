/** What the release checks share: the one result file, what may be written to it, and how a person is asked. */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHmac, randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import type { z } from "zod";
import catalog from "../../src/clay/action-catalog.json" with { type: "json" };

export type Verdict = "pass" | "fail" | "couldn't tell";

/** One Clay (or gw) command as it is kept: no ids, names, addresses or row data. */
export interface Ran {
  command: string;
  exitCode: number;
  answer: string;
}

export interface Outcome {
  verdict: Verdict;
  why: string;
  /** What Clay does, in a few words, where a mark alone says too little: the summary and `show` print it. */
  answer?: string;
  /** False when another run for the same client would end the same way. Not kept. */
  again?: boolean;
}

export interface Result extends Outcome {
  id: string;
  title: string;
  /** The claim this settles, with the pull request that makes it. */
  settles: string;
  /** What to do when it isn't a pass. */
  otherwise: string;
  /** The commit the check ran on: results of an older one stay in the file until that check runs again. */
  commit: string;
  /** A code of the Clay workspace it is about, which can't be turned back into its id. Part A has none. */
  workspace?: string;
  at: string;
  seconds: number;
  ran: Ran[];
  /** A later run that didn't get to this check, so this result stayed, and why it didn't. */
  tried?: { at: string; why: string };
}

/** One run of Part B, for B10. */
export interface BalanceRun {
  commit: string;
  at: string;
  /** Its workspace, as on a result. */
  workspace?: string;
  /** The checks that sent what they ask, with an answer to everything. */
  checks: string[];
  /** How far the balance fell. Null while that isn't known, and `open` says why. */
  spent: { data: number; action: number | null } | null;
  open?: string;
  /** What Clay's own answers say the Salesforce queries cost. `silent`: so many of them didn't say. */
  own?: { queries: number; silent: number; data: number; action: number };
  /** How far it fell while this script sent nothing. `after`: only after the last command, where a charge may be booked late. */
  idle?: { data: number; action: number; after?: true };
}

export interface Report {
  about: string;
  clay: "live" | "simulated";
  /** What Clay charged for Part C's runs in this workspace, and the same with every charge that isn't final at its most. */
  creditsUsed?: { partC: number; counted: number; most: number };
  results: Result[];
  /** Every run of Part B that sent something, since the last one with all checks on that commit. */
  balance?: BalanceRun[];
}

export interface Check {
  id: string;
  title: string;
  settles: string;
  otherwise: string;
  /** It says how things are now, so an earlier result never stands in for it. */
  now?: true;
}

/** The person said no, or there was nobody to ask: the check isn't run, and nothing else stops. */
export class NotRun extends Error {}
/** It never began: a no, or what it builds on isn't there. An earlier result of the same commit still holds. */
export class Skipped extends NotRun {}
/** Nothing more may run in this part: the login changed workspace, or the person left. */
export class StopPart extends Error {}

export interface Io {
  say(line?: string): void;
  /** One typed line, or null when the terminal was closed or Ctrl-D was pressed. */
  ask(question: string): Promise<string | null>;
  isTerminal: boolean;
}

export function terminalIo(): Io & { close(): void } {
  const decoder = new TextDecoder();
  const waiting: ((line: string | null) => void)[] = [];
  const lines: string[] = [];
  let part = "";
  let ended = false;
  const end = () => {
    ended = true;
    for (const w of waiting.splice(0)) w(null);
  };
  process.stdin.on("data", (d: Uint8Array) => {
    part += decoder.decode(d, { stream: true });
    for (let i = part.indexOf("\n"); i >= 0; i = part.indexOf("\n")) {
      const line = part.slice(0, i).replace(/\r$/, "");
      part = part.slice(i + 1);
      const w = waiting.shift();
      if (w) w(line);
      else lines.push(line);
    }
  });
  process.stdin.on("end", end);
  process.stdin.on("error", end);
  process.stdin.pause();
  return {
    isTerminal: !!process.stdin.isTTY && !!process.stdout.isTTY,
    say: (line = "") => void process.stdout.write(`${line}\n`),
    ask(question) {
      // What was typed before the question isn't an answer to it.
      lines.length = 0;
      process.stdout.write(question);
      if (ended) return Promise.resolve(null);
      process.stdin.resume();
      return new Promise((resolve) => waiting.push(resolve)).then((line) => {
        process.stdin.pause();
        if (line === null) process.stdout.write("\n");
        return line as string | null;
      });
    },
    close: () => process.stdin.destroy(),
  };
}

/** Only a typed yes is a yes: Enter, Ctrl-D and anything else are a no. */
export async function yes(io: Io, question: string): Promise<boolean> {
  return /^y(es)?$/i.test(((await io.ask(`${question} Type yes or no: `)) ?? "").trim());
}

/** What the person saw, for a check only eyes can make. */
export async function saw(io: Io, question: string): Promise<Verdict> {
  const said = ((await io.ask(`${question} [y/n/? if unsure]: `)) ?? "?").trim().toLowerCase();
  return /^y(es)?$/.test(said) ? "pass" : /^no?$/.test(said) ? "fail" : "couldn't tell";
}

// What may be kept --------------------------------------------------------------------------------------------------

const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Takes out of Clay's own sentences what names somebody or opens something. `known` are this client's own words. */
export function scrub(text: string, known: readonly string[] = []): string {
  let out = text.replace(/https?:\/\/[^\s"'<>)]+/gi, "<url>").replace(/[^\s"'<>@=:,;()]+@[^\s"'<>@,;()]+\.[^\s"'<>@,;()]+/g, "<email>");
  for (const word of [...new Set(known)].filter((w) => w.trim().length > 2).sort((a, b) => b.length - a.length)) {
    out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escaped(word.trim())}(?![\\p{L}\\p{N}])`, "giu"), "<name>");
  }
  return out
    .replace(/\b([a-z]{1,12})_(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{4,}\b/g, "<$1 id>")
    // A Salesforce ID: 15 or 18 letters and digits, always with several digits.
    .replace(/\b(?=(?:[A-Za-z]*\d){3})[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?\b/g, "<id>")
    .replace(/\b(?=[\w-]*\d)(?=[\w-]*[A-Za-z])[\w-]{20,}\b/g, (m) => (/^[0-9a-f]{8}-[0-9a-f]{4}-/.test(m) ? "<id>" : "<key>"))
    .replace(/\+?\d[\d ().-]{8,}\d/g, (m) => (/^\d{4}-\d{2}-\d{2}/.test(m) ? m : "<number>"));
}

/** Clay's messages quote what the person wrote or a record holds. */
const unquoted = (s: string) => s.replace(/"[^"]{1,200}"/g, '"<text>"').replace(/'[^']{2,200}'/g, "'<text>'");

/**
 * Clay's own words: every key and word of its CLI's reference, the keys of a held request, and its catalog's actions.
 * Whatever else an answer holds may be the client's, so it isn't kept.
 */
const clays = (() => {
  let found: { keys: Set<string>; words: Set<string>; actions: Set<string> } | undefined;
  return () => {
    if (!found) {
      const reference = readFileSync(join(import.meta.dir, "..", "..", "fixtures", "clay-cli", "cli-reference-1.39.0.md"), "utf8");
      const more = ["rowIds", "rows", "recordIds", "triggerId", "launchSequences", "startingNodeId", "preserveSuppliedInputs", "seedSourceContext", "incomingEdges", "webhookUrl", "listMode", "creditCost", "toolType", "snapshotId"];
      found = { keys: new Set([...more, ...[...reference.matchAll(/"([A-Za-z]\w*)"\s*:/g)].map((m) => m[1]!)]), words: new Set(reference.match(/[A-Za-z][\w-]*/g)), actions: new Set((catalog.actions as { key: string }[]).map((a) => a.key)) };
    }
    return found;
  };
})();
const isWord = (key: string, v: string) => (key === "key" || key === "actionKey" ? clays().actions.has(v) : v.split(/[.:]/).every((w) => clays().words.has(w)));

const WORD_KEYS = new Set(["status", "action", "decision", "code", "kind", "type", "nodeType", "triggerType", "dataType", "operator", "operation", "entityType", "combinationMode", "tier", "scopeType", "recurrenceType", "periodUnit", "timeUnit", "mode", "waitStatus", "role", "key", "actionKey"]);
const NUMBER_KEYS = new Set(["count", "balance", "actionExecutionBalance", "limit", "number", "data", "action", "dataCreditsUsed", "actionCreditsUsed", "status", "nodeCount", "basic", "actionExecution"]);
/** Objects whose keys, all the way down, are the client's own field and input names. */
const NAMED_BY_CLIENT = new Set(["properties", "inputs", "values", "fields", "inputMappingConfig", "inputOverrides", "inputSchema", "outputSchema", "mappedParameters", "nodeConfig", "config"]);

function textShape(key: string, v: string): string {
  if (/^\d{4}-\d{2}-\d{2}T[\d:]+(\.\d+)?/.test(v)) return /\.\d+/.test(v) ? "<date with milliseconds>" : "<date>";
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return "<date>";
  if (/^https?:/i.test(v)) return "<url>";
  if (/@/.test(v)) return "<email>";
  const id = /^([a-z]{1,12})_[A-Za-z0-9]{3,}$/.exec(v);
  if (id && /\d/.test(v)) return `<${id[1]} id>`;
  if (WORD_KEYS.has(key) && /^[A-Za-z][\w.:-]{0,40}$/.test(v) && isWord(key, v)) return v;
  return v === "" ? "" : "<text>";
}

interface Hide {
  /** Words and numbers too: what is read is somebody's data. */
  rows?: boolean;
  /** Inside a filter, whose `key` is a field of the client's. */
  filter?: boolean;
  /** Inside an object the client named the keys of. */
  named?: boolean;
  /** For the person's own screen, which may show a key Clay's reference doesn't have. */
  screen?: boolean;
}

/** The shape of Clay's answer: every key Clay's reference knows, every type, and no value that belongs to the client. */
export function shape(v: unknown, o: Hide = {}, key = "", depth = 0): unknown {
  if (v === null || typeof v === "boolean") return v;
  if (typeof v === "number") return !o.rows && NUMBER_KEYS.has(key) ? v : "<number>";
  if (typeof v === "string") return textShape(o.rows || (o.filter && key === "key") ? "" : key, v);
  // A number in a list is a record's id, whatever the list is called.
  if (Array.isArray(v)) return depth > 9 ? "<list>" : [...v.slice(0, 2).map((x) => (typeof x === "number" ? "<number>" : shape(x, o, key, depth + 1))), ...(v.length > 2 ? [`… ${v.length - 2} more`] : [])];
  if (typeof v !== "object") return "<unknown>";
  if (depth > 9) return "<object>";
  const named = o.named || NAMED_BY_CLIENT.has(key);
  return Object.fromEntries(Object.entries(v).map(([k, x], i) => {
    const known = !named && (o.screen ? /^[A-Za-z][A-Za-z_|]{0,39}$/.test(k) : clays().keys.has(k));
    // Under a key that isn't Clay's, nothing is.
    return [known ? k : `<key ${i + 1}>`, shape(x, { ...o, filter: o.filter || key === "filter", named: !known }, known ? k : "", depth + 1)];
  }));
}

const MOST_KEPT = 1_800;
const cut = (s: string) => (s.length > MOST_KEPT ? `${s.slice(0, MOST_KEPT)} … cut` : s);

/** Clay's answer as it is kept, or as it is shown: Clay's own sentences are for the screen, because they can name anything. */
export function kept(a: { json?: unknown; error?: { code: string; message: string; details?: unknown } }, known: readonly string[], o: { rows?: boolean; screen?: boolean; hide?: readonly string[] } = {}): string {
  if (a.error) {
    const { code, details } = a.error;
    // Of any length, unlike the known words: these are values a refusal may repeat.
    const message = [...(o.hide ?? [])].filter((v) => v.trim()).sort((x, y) => y.length - x.length).reduce((m, v) => m.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escaped(v.trim())}(?![\\p{L}\\p{N}])`, "giu"), "<value>"), a.error.message);
    return cut(JSON.stringify({ error: { code, message: o.hide && !o.hide.length ? "<not shown: it may name a value>" : o.screen ? scrub(unquoted(message), known).slice(0, 400) : "<on the screen only>", ...(details === undefined ? {} : { details: shape(details, o) }) } }));
  }
  return a.json === undefined ? "(no JSON)" : cut(JSON.stringify(shape(a.json, o)));
}

// The result file ----------------------------------------------------------------------------------------------------

const ABOUT = "Greenware's last checks before a release (RELEASE-CHECKS.md). Hand this file to an agent: each result says what it settles, what to do when it isn't a pass, and when (at) and on which commit it was made. Names, addresses, ids, keys and row data are left out.";

export function readReport(path: string, clay: Report["clay"]): Report {
  if (!existsSync(path)) return { about: ABOUT, clay, results: [] };
  try {
    const report = JSON.parse(readFileSync(path, "utf8")) as Report;
    if (!Array.isArray(report.results) || !Array.isArray(report.balance ?? [])) throw new Error("not a result file");
    return report;
  } catch {
    // Somebody's edit broke it: keep that copy, and never lose a result over it.
    renameSync(path, `${path}.unreadable`);
    return { about: ABOUT, clay, results: [] };
  }
}

/** Written whole and then renamed, so a run that is cut off never leaves half a file. */
export function writePrivate(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const part = `${path}.${process.pid}.part`;
  writeFileSync(part, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(part, path);
}

/** One of the files kept outside the checkout can't be read, so what it knew is unknown. */
export class Damaged extends Error {
  constructor(readonly path: string) {
    super(`${path} is damaged`);
  }
}
/** What was kept there, or null when there is no such file. */
export function readKept<T>(path: string, as: z.ZodType<T>): T | null {
  if (!existsSync(path)) return null;
  try {
    return as.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    throw new Damaged(path);
  }
}

/**
 * The same short code for the same workspace on this machine, and no way back: the salt stays in `dir`, outside the
 * result file. When the salt is gone every workspace gets a new code, so older results count as another client's.
 */
export function workspaceCode(dir: string, workspace: string): string {
  const path = join(dir, "salt");
  let salt = existsSync(path) ? readFileSync(path, "utf8").trim() : "";
  if (!/^[0-9a-f]{64}$/.test(salt)) {
    salt = randomBytes(32).toString("hex");
    rmSync(path, { force: true });
    writeFileSync(path, `${salt}\n`, { mode: 0o600 });
  }
  return createHmac("sha256", salt).update(workspace).digest("hex").slice(0, 12);
}

export class Recorder {
  readonly done: Result[] = [];
  /** The checks whose result is an earlier one. */
  readonly kept = new Set<string>();
  /** The client's own words, which no saved sentence may hold. */
  known: string[] = [];
  /** The code of the workspace these checks look at. */
  workspace?: string;
  /** Something this run had to do first didn't work, so it isn't a success whatever was kept. */
  failed = false;

  constructor(
    readonly path: string,
    private readonly clay: Report["clay"],
    readonly commit: string,
    private readonly io: Io,
  ) {}

  /** Runs one check. Whatever goes wrong inside it is its own result, and the next one still runs. */
  async run(c: Check, body: (ran: Ran[]) => Promise<Outcome>): Promise<Result> {
    this.io.say(`\n── ${c.id}  ${c.title}`);
    const began = Date.now();
    const ran: Ran[] = [];
    let outcome: Outcome;
    let stop: StopPart | undefined;
    let skipped = false;
    try {
      outcome = await body(ran);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (e instanceof StopPart) stop = e;
      skipped = e instanceof StopPart || e instanceof Skipped;
      const ours = e instanceof NotRun || e instanceof StopPart;
      // An error nobody planned can quote what Clay said. With a client's login its text stays on the screen.
      if (!ours && this.known.length) this.io.say(`  ${message}`);
      outcome = { verdict: "couldn't tell", why: ours ? message : this.known.length ? "The check itself broke; what it said is on your screen only. Run this part again." : `The check itself broke: ${message}` };
    }
    const now = { ...outcome, ran, seconds: Math.round((Date.now() - began) / 1000) };
    const result = skipped ? this.skip(c, now) : this.keep(c, now);
    if (stop) throw stop;
    return result;
  }

  /**
   * A check that never began, or was cut off, takes nothing away: the result it already has on this same commit, for this
   * same client, stays, with a note of the try.
   */
  skip(c: Check, o: Outcome & { ran: Ran[]; seconds: number }): Result {
    const report = readReport(this.path, this.clay);
    const before = report.results.find((r) => r.id === c.id && r.commit === this.commit);
    if (!before || !this.commit || c.now) return this.keep(c, o);
    if (before.workspace !== this.workspace) return this.keep(c, { ...o, why: `${o.why} The earlier result came from another client's workspace, so it wasn't kept.` });
    before.tried = { at: new Date().toISOString(), why: scrub(o.why, this.known) };
    writePrivate(this.path, report);
    this.io.say(`  ${o.why}\n  The result from ${when(before)} stays.`);
    this.kept.add(c.id);
    return this.finished(before);
  }

  /** Written before anything is sent, for a run that never gets to its end: what the file said may not be true any more. */
  ahead(c: Check, o: Outcome): void {
    this.write(readReport(this.path, this.clay), this.result(c, { ...o, ran: [], seconds: 0 }));
  }

  /** Changes the list of Part B's runs, and gives those on this commit. */
  balance(change: (runs: BalanceRun[]) => BalanceRun[]): BalanceRun[] {
    const report = readReport(this.path, this.clay);
    report.balance = change(report.balance ?? []);
    writePrivate(this.path, report);
    return report.balance.filter((r) => r.commit === this.commit);
  }

  private result(c: Check, o: Outcome & { ran: Ran[]; seconds: number }): Result {
    const clean = (s: string) => scrub(s, this.known);
    return {
      id: c.id, title: c.title, verdict: o.verdict, ...(o.answer ? { answer: clean(o.answer) } : {}), why: clean(o.why), settles: c.settles, otherwise: c.otherwise, commit: this.commit, ...(this.workspace ? { workspace: this.workspace } : {}),
      at: new Date().toISOString(), seconds: o.seconds, ran: o.ran.map((r) => ({ command: clean(r.command), exitCode: r.exitCode, answer: clean(r.answer) })),
    };
  }

  private write(report: Report, result: Result): void {
    report.results = [...report.results.filter((r) => r.id !== result.id), result].sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
    writePrivate(this.path, report);
  }

  private finished(result: Result): Result {
    const at = this.done.findIndex((r) => r.id === result.id);
    if (at < 0) this.done.push(result);
    else this.done[at] = result;
    this.io.say(`${mark(result.verdict)} ${result.id} ${result.verdict}: ${result.why}`);
    return result;
  }

  keep(c: Check, o: Outcome & { ran: Ran[]; seconds: number }): Result {
    const result = this.result(c, o);
    this.write(readReport(this.path, this.clay), result);
    this.kept.delete(c.id);
    return this.finished(result);
  }

  credits(partC: number, counted: number, most: number): void {
    writePrivate(this.path, { ...readReport(this.path, this.clay), creditsUsed: { partC, counted, most } });
  }
}

export const when = (r: { at: string }): string => `${r.at.slice(0, 16).replace("T", " ")} UTC`;
export const mark = (v: Verdict) => (v === "pass" ? "✓" : v === "fail" ? "✗" : "?");

/** 1 when something failed, 3 when nothing failed but something is still open, 0 when everything passed. */
export const exitCode = (results: readonly Outcome[]): number => (results.some((r) => r.verdict === "fail") ? 1 : results.some((r) => r.verdict !== "pass") ? 3 : 0);

/** One run at a time in this checkout: two would write the same result file and list of created things. */
export function onlyOne(dir: string): () => void {
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, "running.lock");
  const holder = existsSync(lock) ? Number(readFileSync(lock, "utf8")) : 0;
  if (holder) {
    let alive = true;
    try {
      process.kill(holder, 0);
    } catch (e) {
      alive = (e as NodeJS.ErrnoException).code === "EPERM";
    }
    if (alive) throw new Error(`the release checks are already running here (pid ${holder})`);
    rmSync(lock, { force: true });
  }
  const fd = openSync(lock, "wx", 0o600);
  writeFileSync(fd, String(process.pid));
  closeSync(fd);
  return () => rmSync(lock, { force: true });
}
