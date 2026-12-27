import { existsSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { writeSignedRecord } from "./artifacts.ts";
import { clientDir, type Factory, FactoryError, loadClient } from "./factory.ts";
import { bareId } from "./function-contracts.ts";
import { nowIso, sha256 } from "./fsutil.ts";
import { canonical, verifyRecord } from "./integrity.ts";
import { isAddress, lookupAddress, vouchForAddress } from "./lookup-address.ts";
import { refuseInStage } from "./questions.ts";
import { oneLine, quoteArg } from "./reasons.ts";
import { refuseSecrets, type Vouched } from "./secrets.ts";
import { withClientLock } from "./standards.ts";

/**
 * Table functions and saved Claygents a person says only read (ORCHID-739). Greenware reads a table function's columns
 * and a Claygent's tools in Clay. Where that doesn't settle it, it counts the function or the agent as a write, and a
 * play on a signal can't be tested through it. A person who knows it can say so. It is used only there: a column or a
 * tool that Clay shows to write always decides.
 *
 * They vouch for the thing as it is that day, so what Clay showed of it is kept with the answer, as a fingerprint: a
 * table's columns with their settings, a Claygent's version, tools and prompt. Once Clay has shown something else, the
 * answer is over for good, even if Clay hides it again (endDeclarations), and the person is asked again. When Clay
 * doesn't show all of that, a change could go unseen, so the answer holds for the one play it was given for.
 *
 * "Clay doesn't show this" is an answer too, and it fits only the same one. A read that failed is no answer: nothing is
 * declared on it, and nothing declared earlier counts while it lasts.
 *
 * A web address is the third thing they can vouch for: that a GET to it only looks something up. The address is all of
 * it, with every query field and every fixed header (lookup-address.ts), so a step that sends another one isn't covered. There is nothing
 * to read in Clay, and nothing there that could change, so it holds for every play of the client. There is no list of
 * safe hosts. Whether a step really is a GET to that address, with its headers fixed, is read in the draft
 * (draft-reach.ts).
 *
 * The record is signed and only a person can write it: a stage agent that could would switch off the check on its own
 * draft. One that is missing, edited or unsigned declares nothing.
 */

export const READ_ONLY_FILE = "read-only-functions.json";

export const ReadOnlyFunctions = z.object({
  functions: z.array(z.object({
    id: z.string().refine((id) => /^[tc]_[A-Za-z0-9_-]+$/.test(id) || lookupAddress(id) === id), name: z.string().optional(), note: z.string().optional(), by: z.string().min(1), at: z.string().min(1),
    /** What Clay answered to each read of it then: a fingerprint, or that it doesn't show this. */
    seen: z.record(z.string(), z.string().min(1)),
    /** The same in a few words, for whoever is asked again. */
    showed: z.string().min(1),
    /** The one play it holds for, when Clay didn't show it in full. */
    play: z.string().min(1).optional(),
    /** Clay has shown something else since, so it counts for nothing. Kept to say what changed. */
    ended: z.object({ at: z.string().min(1), shown: z.string().min(1) }).optional(),
  })),
  mac: z.string().optional(),
});
export type ReadOnlyFunction = z.infer<typeof ReadOnlyFunctions>["functions"][number];

const pathOf = (f: Factory, clientId: string) => join(clientDir(f, clientId), READ_ONLY_FILE);

/** The declared functions, or why the record can't be used. `older`: it is Greenware's own, from before it kept all it needs, so a new declaration may replace it. */
export function loadReadOnly(f: Factory, clientId: string): { functions: ReadOnlyFunction[]; problem: string | null; older?: true } {
  const p = pathOf(f, clientId);
  if (!existsSync(p)) return { functions: [], problem: null };
  try {
    const raw = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
    const parsed = ReadOnlyFunctions.safeParse(raw);
    if (verifyRecord(f.root, raw)) {
      if (parsed.success) return { functions: parsed.data.functions, problem: null };
      return { functions: [], older: true, problem: `${READ_ONLY_FILE} was written by an earlier version of Greenware, which kept less of what Clay showed, so it declares nothing now. Declare each one again (gw client read-only ${clientId} <id>), which replaces the file` };
    }
  } catch {
    /* not JSON: the same answer */
  }
  return { functions: [], problem: `${READ_ONLY_FILE} was edited by hand or isn't this factory's, so it declares nothing. Restore it, or delete it and declare each function again` };
}

// ---------------------------------------------------------------------------------------------------------------------
// What a person vouches for

/** What Clay shows of a table function or a Claygent now. */
export interface Shown {
  /** A read of it failed, so nobody can say what it is now: it can't be declared, and no earlier answer covers it. Clay saying that it doesn't show something is an answer. */
  unread: boolean;
  /** What each read of it answered: anything else means it isn't what was declared. */
  seen: Record<string, string>;
  /** The same in a few words. */
  showed: string;
  /** Clay shows everything that decides what it does, so a change can't go unseen. */
  whole: boolean;
  /** What a person vouches for by declaring it, to go after "that". */
  vouch: string;
}

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);
/** A name from Clay, as one short line that can't end the quotes it stands in. */
const plain = (v: unknown, max = 60) => (typeof v === "string" ? v.replace(/[\s\p{C}]+/gu, " ").replaceAll('"', "'").trim().slice(0, max) : "");
/** Counts that change when it runs, not when it is edited. */
const COUNTS = new Set(["numSourceRecords", "numRecords", "rowCount", "lastRunAt"]);
const without = (v: unknown, drop: ReadonlySet<string>): unknown =>
  Array.isArray(v) ? v.map((x) => without(x, drop)) : isRecord(v) ? Object.fromEntries(Object.entries(v).flatMap(([k, x]) => (drop.has(k) ? [] : [[k, without(x, drop)]]))) : v;

/** Whether a formula column says what it computes. */
export const showsFormula = (column: Raw): boolean => isRecord(column.settings) && Object.entries(column.settings).some(([k, v]) => /formula/i.test(k) && typeof v === "string" && v.trim() !== "");

/** Whether a column shows what it is set to do, and leaves nothing to another function, agent or connection. */
function showsItself(column: Raw): boolean {
  const settings = isRecord(column.settings) ? column.settings : {};
  // Clay may call a formula column plain and say so elsewhere.
  if (column.type !== "action") return column.type === "formula" || /formula/i.test(JSON.stringify([column.dataType ?? "", Object.keys(column), settings])) ? showsFormula(column) : (column.type === "basic" || column.type === "source") && isRecord(column.settings);
  const inputs = Object.entries(settings).some(([k, v]) => /input|param|config|mapping|binding/i.test(k) && (Array.isArray(v) || isRecord(v)) && Object.keys(v).length > 0);
  return inputs && typeof settings.actionKey === "string" && !/subroutine|claygent|agent|routine|mcp|(?:^|[^A-Za-z0-9])(?:t|c|wf)_[A-Za-z0-9]{3}/i.test(JSON.stringify(settings));
}

/** What each read must hold to say anything: whatever it names is there, so without this Clay only failed to show it. */
const HOLDS: [string, (body: Raw, id: string) => boolean][] = [
  ["tables columns get", (body) => rowsOf(body) !== null],
  ["claygents get", (body, id) => typeof body.id === "string" && bareId(body.id) === bareId(id)],
  ["functions get", (body, id) => typeof body.id === "string" && bareId(body.id) === bareId(id)],
  ["workflows graph get", (body) => isRecord(body.summary) || Array.isArray(body.nodes)],
  // A published version has steps.
  ["workflows snapshots get", (body) => Array.isArray(body.nodes) && body.nodes.length > 0],
];
/** The keys an error's own body has. A run that failed has an `error` too, beside everything else about it. */
const ERROR_ONLY = new Set(["error", "message", "code", "status", "statusCode", "details", "hint", "retryable", "requestId", "ok", "success"]);

/**
 * What Clay answered to a read, or undefined when it answered nothing, whatever its exit code said: an empty body, an
 * error in place of one, or a list that is never empty come back empty. Clay's own no, a text or null, is an answer.
 */
export function answered(args: readonly string[], answer: unknown): unknown {
  if (!isRecord(answer)) return answer;
  const keys = Object.keys(answer);
  if (!keys.length || (answer.error && keys.every((k) => ERROR_ONLY.has(k)))) return undefined;
  const must = HOLDS.find(([read]) => args.join(" ").startsWith(`${read} `));
  return must && (answer.error || !must[1](answer, args[must[0].split(" ").length]!)) ? undefined : answer;
}

const rowsOf = (columns: unknown): Raw[] | null => (isRecord(columns) && Array.isArray(columns.data) && columns.data.length && columns.data.every(isRecord) ? (columns.data as Raw[]) : null);

/** The reads that show what one is, by the name their answer is kept under. */
const partOf = (args: readonly string[]): string => args.slice(0, -1).join(" ");
const COLUMNS = "tables columns get";
/**
 * One answer, as it is kept. Clay's own no is kept as it was given: "not on your plan" isn't "there is no such table".
 * Of a table shown in full, only what decides counts. Otherwise everything Clay shows does, and when it was last edited.
 */
const keep = (part: string, answer: unknown, whole: boolean): string =>
  typeof answer === "string" ? answer : answer === null || answer === undefined ? "not shown" : sha256([canonical(whole && part === COLUMNS ? without(rowsOf(answer) ?? answer, new Set([...COUNTS, "updatedAt"])) : without(answer, COUNTS))]);

/** Rows in one order, whatever order Clay lists them in. */
export const inOrder = <T>(rows: readonly T[]): T[] => rows.map((row) => [canonical(row), row] as const).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, row]) => row);

/** What Clay's help calls a setting of a column, a source, an agent or a tool: whatever is in there counts, a number or a time included. */
const SETTINGS: ReadonlySet<string> = new Set(["settings", "config", "inputSchema", "outputSchema", "search", "audience"]);
/** Lists that say the same in any order. */
const ANY_ORDER: ReadonlySet<string> = new Set(["data", "tools", "sources"]);
const FIGURES = "(?:run|row|record|call|execution|credit|error|success|failure)s?";
const FIGURE = new RegExp(`^(?:num|total)(?:Source)?${FIGURES}$|^${FIGURES}(?:Count|Total|Used|Spent)$|^runs$`, "i");
/** Beside those settings: when it was made, edited or last ran, and how much it has run. `maxRuns` or `retryCount` is a setting. */
const isUse = (key: string, v: unknown): boolean =>
  (/^(?:created|updated|modified|edited|last[A-Z][A-Za-z]*)At$/.test(key) && (v === null || typeof v === "string" || typeof v === "number")) ||
  (typeof v === "number" && FIGURE.test(key));
/** What it is set to do, without its use. A field nobody knows counts. */
const setTo = (v: unknown, key = ""): unknown => {
  if (SETTINGS.has(key)) return v;
  if (Array.isArray(v)) return ANY_ORDER.has(key) ? inOrder(v.map((x) => setTo(x))) : v.map((x) => setTo(x));
  return isRecord(v) ? Object.fromEntries(Object.entries(v).flatMap(([k, x]) => (isUse(k, x) ? [] : [[k, setTo(x, k)]]))) : v;
};

/**
 * One answer about a function or a Claygent as a short text that changes when what it does may have, and not when it
 * runs. Of a workflow function that is the version its callers run. Undefined for a read that failed, and for one that
 * says nothing of its own.
 */
export function contentOf(args: readonly string[], answer: unknown): string | undefined {
  const part = partOf(args);
  if (args[0] === "workflows") return part === "workflows get" && answer !== undefined ? (isRecord(answer) && typeof answer.publishedSnapshotId === "string" ? answer.publishedSnapshotId : "not published") : undefined;
  if (answer === undefined || typeof answer === "string") return answer;
  if (answer === null) return "not shown";
  // Of what Clay shows only from outside, the time of the last edit is all that tells of one.
  const outside = part === COLUMNS || (isRecord(answer) && isRecord(answer.version) && Array.isArray(answer.tools)) ? undefined : isRecord(answer) ? answer.updatedAt : undefined;
  // Clay puts its workspace around every answer, and somebody may rename that one.
  const own = isRecord(answer) && isRecord(answer.workspace) ? { ...answer, workspace: answer.workspace.id } : answer;
  return sha256([canonical({ is: setTo(own), ...(outside === undefined ? {} : { edited: outside }) })]).slice(0, 16);
}

const some = (names: readonly string[], one: string) => `the ${one}${names.length === 1 ? "" : "s"} ${names.slice(0, 5).join(", ")}${names.length > 5 ? ` and ${names.length - 5} more` : ""}`;
const doing = (rows: readonly Raw[]) => rows.filter((c) => c.type !== "basic" && c.type !== "source").map((c) => `"${plain(c.name) || plain(c.id)}"${isRecord(c.settings) && plain(c.settings.actionKey) ? ` (${plain(c.settings.actionKey)})` : ""}`);
/** What one answer shows, in a few words. */
function inWords(part: string, answer: unknown): string {
  if (part === "claygents get") {
    const a = isRecord(answer) ? answer : {};
    if (!Array.isArray(a.tools)) return "none of its tools";
    const tools = a.tools.map((x) => `"${isRecord(x) ? plain(x.key) || (isRecord(x.routine) ? plain(x.routine.id) : "") || plain(x.type) || "a tool" : "a tool"}"`);
    return `${isRecord(a.version) && typeof a.version.number === "number" ? `version ${a.version.number} with ` : ""}${tools.length ? some(tools, "tool") : "no tools"}`;
  }
  const rows = part === COLUMNS ? rowsOf(answer) : null;
  if (!rows) return part === COLUMNS ? "none of its columns" : "an edit to the function itself";
  const names = doing(rows);
  return names.length ? some(names, "column") : "only columns that hold plain values";
}

/** Read what Clay shows of it. */
export function whatClayShows(id: string, readClay: (args: string[]) => unknown): Shown {
  if (isAddress(id)) return { unread: false, seen: {}, showed: "a web address", whole: true, vouch: vouchForAddress(id) };
  const read = (args: string[]) => answered(args, readClay(args));
  if (id.startsWith("c_")) {
    const agent = read(["claygents", "get", id]);
    const a = isRecord(agent) ? agent : {};
    const version = isRecord(a.version) ? a.version : {};
    // What an MCP server or a function it calls does can change while the agent stays the same.
    const own = Array.isArray(a.tools) && a.tools.every((x) => isRecord(x) && (x.type === "document_source" || x.type === "integration"));
    const whole = a.id === id && typeof version.id === "string" && typeof version.number === "number" && own && typeof a.prompt === "string" && a.prompt.trim() !== "";
    const has = Array.isArray(a.tools) ? (a.tools.length ? `the ${a.tools.length} tool${a.tools.length === 1 ? "" : "s"} it has now` : "no tools now") : "tools Clay doesn't show";
    return {
      unread: agent === undefined, seen: { "claygents get": keep("claygents get", agent, whole) }, showed: inWords("claygents get", agent), whole,
      vouch: `this agent sends nothing and changes nothing, with ${has}${typeof version.number === "number" ? `, at version ${version.number}${version.number > 1 ? " and at the older ones a step may still use" : ""}` : ""}`,
    };
  }
  const columns = read(["tables", "columns", "get", id]);
  const data = rowsOf(columns);
  const whole = !!data && data.every(showsItself);
  const does = doing(data ?? []);
  const names = does.slice(0, 5);
  const itself = whole ? null : read(["functions", "get", id]);
  return {
    unread: columns === undefined || itself === undefined,
    seen: { [COLUMNS]: keep(COLUMNS, columns, whole), ...(whole ? {} : { "functions get": keep("functions get", itself, false) }) },
    showed: inWords(COLUMNS, columns),
    whole,
    vouch: names.length
      ? `${names.join(", ")}${does.length > names.length ? ` and ${does.length - names.length} more` : ""} ${does.length === 1 ? "sends nothing and changes nothing, as that column is" : "send nothing and change nothing, as those columns are"} set up now`
      : "nothing in it sends or changes anything, as it is set up now. Clay shows Greenware none of its columns",
  };
}

/** Whether a person declared this, as Clay shows it now, for every play or for this one. */
export const covers = (functions: readonly ReadOnlyFunction[], id: string, shown: Pick<Shown, "seen" | "whole" | "unread">, play: string): boolean =>
  !shown.unread && functions.some((x) => x.id === id && !x.ended && canonical(x.seen) === canonical(shown.seen) && (x.play === undefined ? shown.whole : x.play === play));

/** Whether Clay showed something here that isn't what was declared. That it shows nothing isn't a change: it may have hidden the same thing. */
const differs = (x: ReadOnlyFunction, part: string, answer: unknown): boolean => !x.ended && x.seen[part] !== undefined && isRecord(answer) && keep(part, answer, x.play === undefined) !== x.seen[part];

/**
 * End every answer about a function or an agent that this read contradicts, in every play, and return what is left
 * standing and what isn't. It is written down at once: the next read may fail, or Clay may hide it again, and then
 * nothing would show the change any more.
 */
export function endDeclarations(f: Factory, clientId: string, functions: ReadOnlyFunction[], args: readonly string[], given: unknown): ReadOnlyFunction[] {
  const answer = answered(args, given);
  const part = partOf(args);
  const over = (x: ReadOnlyFunction) => x.id === args.at(-1) && differs(x, part, answer);
  if (!functions.some(over)) return functions;
  return withClientLock(f, clientId, () => {
    const now = loadReadOnly(f, clientId);
    if (now.problem) return [];
    const shown = inWords(part, answer);
    const next = now.functions.map((x) => (over(x) ? { ...x, ended: { at: nowIso(), shown: part === "functions get" || shown !== x.showed ? shown : shown.startsWith("none of its") ? `something else about it, though still ${shown}` : `${shown}, set up differently` } } : x));
    writeSignedRecord(f, pathOf(f, clientId), READ_ONLY_FILE, { functions: next });
    return next;
  });
}

/** What became of the last word given about it for this play, as a sentence without its full stop. Null while it stands, and when none was given. */
export function whyEnded(functions: readonly ReadOnlyFunction[], id: string, play: string): string | null {
  const last = functions.filter((x) => x.id === id && (x.play === undefined || x.play === play)).sort((a, b) => a.at.localeCompare(b.at)).at(-1);
  return last ? overNow(last) : null;
}
/** The same of one answer. */
export const overNow = (x: ReadOnlyFunction): string | null =>
  x.ended ? `A person said on ${x.at.slice(0, 10)} that it only reads, when Clay showed ${x.showed}. Clay has since shown ${x.ended.shown}, so that answer is over` : null;

/** The client's function catalog as id → name, or null when there is none to check against. */
export function namesOf(f: Factory, clientId: string): Map<string, string> | null {
  try {
    const raw = JSON.parse(readFileSync(join(clientDir(f, clientId), "functions.json"), "utf8")) as { functions?: { id?: unknown; name?: unknown }[] };
    return new Map((raw.functions ?? []).flatMap((x) => (typeof x.id === "string" ? [[bareId(x.id), typeof x.name === "string" ? x.name : bareId(x.id)] as const] : [])));
  } catch {
    return null;
  }
}

/** Said wherever a person is asked for one. */
export const WRONG_DECLARATION = "a wrong declaration could let a test send something real";

/** The command that declares one. */
export const readOnlyCommand = (clientId: string, id: string, play?: string) => `gw client read-only ${clientId} ${/^[\w<>-]+$/.test(id) ? id : quoteArg(oneLine(id))}${play ? ` --play ${play}` : ""}`;

/** Why nothing is declared while Clay can't be read: there is nothing to vouch for. */
export const noAnswer = (id: string) => new FactoryError(`Clay gave no answer about ${id}, so nobody can say what it does now and nothing was recorded. Run this again in a moment. If it keeps failing, gw doctor checks the client's Clay login`);

export interface Declared { id: string; name?: string; changed: boolean; /** The one play it holds for. */ play?: string; vouch?: string }

/**
 * Record that a table function or a Claygent only reads, as Clay shows it now, that a GET to an address does, or with `revoke` take back every answer
 * about it. `play` is the play it is for, needed only when Clay doesn't show it in full. Refused inside a stage.
 */
export function declareReadOnly(f: Factory, clientId: string, given: string, o: { read: (args: string[]) => unknown; play?: string; note?: string; vouched?: Vouched; revoke?: boolean; by?: string }): Declared {
  refuseInStage("Saying that a function or an agent only reads");
  refuseSecrets(o.note, "--note", o.vouched);
  loadClient(f, clientId);
  const id = lookupAddress(given) ?? bareId(given.trim());
  if (/^(?:https?:)?\/\//i.test(id) && lookupAddress(id) !== id) throw new FactoryError(`"${given.trim().slice(0, 300)}" isn't an address a person can vouch for. Write it as https://host/path, with every query field the step sends and {row} for a value from the record: "https://api.example.com/v1/company?domain={row}". A header the step fixes follows it: [accept: application/json]. It can't be on this machine or a private network, and can't hold a login, a key, token or secret (the connection holds it), a #part, the same field twice, or a field that changes the method`);
  if (id.startsWith("wf_")) throw new FactoryError(`${id} is a workflow function: Greenware reads its steps itself, so there is nothing to declare`);
  if (!isAddress(id) && !/^[tc]_[A-Za-z0-9_-]+$/.test(id)) throw new FactoryError(`"${given}" isn't the id of a table function (t_abc123: gw client functions ${clientId} lists them) or of a Claygent (c_abc123: gw clay --client ${clientId} claygents list), or a web address a step looks something up at (https://host/path)`);
  const usable = () => {
    const { functions, problem, older } = loadReadOnly(f, clientId);
    if (problem && !older) throw new FactoryError(problem);
    return functions;
  };
  let functions = usable();
  // Only functions are in the catalog; a Claygent is named by its id.
  const catalog = id.startsWith("t_") ? namesOf(f, clientId) : null;
  const name = catalog?.get(id);
  const save = (change: (now: ReadOnlyFunction[]) => ReadOnlyFunction[]) => withClientLock(f, clientId, () =>
    writeSignedRecord(f, pathOf(f, clientId), READ_ONLY_FILE, { functions: change(usable()).sort((a, b) => a.id.localeCompare(b.id) || (a.play ?? "").localeCompare(b.play ?? "")) }));
  if (o.revoke) {
    const had = functions.find((x) => x.id === id);
    if (had) save((now) => now.filter((x) => x.id !== id));
    return { id, ...(name ?? had?.name ? { name: name ?? had?.name } : {}), changed: !!had };
  }
  if (catalog && name === undefined) throw new FactoryError(`${id} isn't in ${clientId}'s function catalog. If it is new in Clay: gw client functions ${clientId}`);
  const shown = whatClayShows(id, (args) => {
    const answer = o.read(args);
    functions = endDeclarations(f, clientId, functions, args, answer);
    return answer;
  });
  if (shown.unread) throw noAnswer(id);
  if (!shown.whole && !o.play) throw new FactoryError(`Clay doesn't show everything ${id} does, so a change to it could go unseen and your word holds for one play. Say which: ${readOnlyCommand(clientId, id, "<play>")}`);
  const play = shown.whole ? undefined : o.play;
  const said = { id, ...(name ? { name } : {}), ...(play ? { play } : {}), vouch: shown.vouch };
  if (functions.some((x) => x.id === id && !x.ended && canonical(x.seen) === canonical(shown.seen) && x.play === play)) return { ...said, changed: false };
  const entry: ReadOnlyFunction = { id, ...(name ? { name } : {}), ...(o.note?.trim() ? { note: o.note.trim() } : {}), by: o.by ?? userInfo().username, at: nowIso(), seen: shown.seen, showed: shown.showed, ...(play ? { play } : {}) };
  // An answer about what it was before says nothing any more; one for another play stays that play's, and so does what became of one for every play.
  save((now) => [...now.filter((x) => x.id !== id || (!!play && x.play !== play && (x.play !== undefined || !!x.ended))), entry]);
  return { ...said, changed: true };
}
