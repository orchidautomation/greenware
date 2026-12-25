import { existsSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { writeSignedRecord } from "./artifacts.ts";
import { clientDir, type Factory, FactoryError, loadClient } from "./factory.ts";
import { bareId } from "./function-contracts.ts";
import { nowIso, sha256 } from "./fsutil.ts";
import { canonical, verifyRecord } from "./integrity.ts";
import { refuseInStage } from "./questions.ts";

/**
 * Table functions and saved Claygents a person says only read (ORCHID-739). Greenware reads a table function's columns
 * and a Claygent's tools in Clay. Where that doesn't settle it, it counts the function or the agent as a write, and a
 * play on a signal can't be tested through it. A person who knows it can say so. It is used only there: a column or a
 * tool that Clay shows to write always decides.
 *
 * They vouch for the thing as it is that day, so what Clay showed of it is kept with the answer, as a fingerprint: a
 * table's columns with their settings, a Claygent's version, tools and prompt. When Clay shows something else, the
 * answer counts for nothing and the person is asked again. When Clay doesn't show all of that, a change could go
 * unseen, so the answer holds for the one play it was given for.
 *
 * The record is signed and only a person can write it: a stage agent that could would switch off the check on its own
 * draft. One that is missing, edited or unsigned declares nothing.
 */

export const READ_ONLY_FILE = "read-only-functions.json";

export const ReadOnlyFunctions = z.object({
  functions: z.array(z.object({ 
    id: z.string().regex(/^[tc]_[A-Za-z0-9_-]+$/), name: z.string().optional(), note: z.string().optional(), by: z.string().min(1), at: z.string().min(1),
    /** The fingerprint of what Clay showed of it then. */
    seen: z.string().min(1),
    /** The one play it holds for, when Clay didn't show it in full. */
    play: z.string().min(1).optional(),
  })),
  mac: z.string().optional(),
});
export type ReadOnlyFunction = z.infer<typeof ReadOnlyFunctions>["functions"][number];

const pathOf = (f: Factory, clientId: string) => join(clientDir(f, clientId), READ_ONLY_FILE);

/** The declared functions, or why the record can't be used. */
export function loadReadOnly(f: Factory, clientId: string): { functions: ReadOnlyFunction[]; problem: string | null } {
  const p = pathOf(f, clientId);
  if (!existsSync(p)) return { functions: [], problem: null };
  try {
    const raw = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
    const parsed = ReadOnlyFunctions.safeParse(raw);
    if (parsed.success && verifyRecord(f.root, raw)) return { functions: parsed.data.functions, problem: null };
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
  /** Its fingerprint: another one means it isn't what was declared. */
  seen: string;
  /** Clay shows everything that decides what it does, so a change can't go unseen. */
  whole: boolean;
  /** What a person vouches for by declaring it, to go after "that". */
  vouch: string;
}

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);
/** A name from Clay, as one short line. */
const plain = (v: unknown, max = 60) => (typeof v === "string" ? v.replace(/[\s\p{C}]+/gu, " ").trim().slice(0, max) : "");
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

/** Read what Clay shows of it. A part Clay doesn't show is in the fingerprint, so an answer given then never fits a later, fuller one. */
export function whatClayShows(id: string, read: (args: string[]) => unknown): Shown {
  if (id.startsWith("c_")) {
    const agent = read(["claygents", "get", id]);
    const a = isRecord(agent) ? agent : {};
    const version = isRecord(a.version) ? a.version : {};
    const whole = a.id === id && typeof version.id === "string" && typeof version.number === "number" && Array.isArray(a.tools) && typeof a.prompt === "string" && a.prompt.trim() !== "";
    const has = Array.isArray(a.tools) ? (a.tools.length ? `the ${a.tools.length} tool${a.tools.length === 1 ? "" : "s"} it has now` : "no tools now") : "tools Clay doesn't show";
    return {
      unread: agent === undefined, seen: sha256([canonical(without(agent ?? null, COUNTS))]), whole,
      vouch: `this agent sends nothing and changes nothing, with ${has}${typeof version.number === "number" ? `, at version ${version.number}${version.number > 1 ? " and at the older ones a step may still use" : ""}` : ""}`,
    };
  }
  const columns = read(["tables", "columns", "get", id]);
  const data = isRecord(columns) && Array.isArray(columns.data) && columns.data.length && columns.data.every(isRecord) ? (columns.data as Raw[]) : null;
  const whole = !!data && data.every(showsItself);
  const does = (data ?? []).filter((c) => c.type !== "basic" && c.type !== "source");
  const names = does.slice(0, 5).map((c) => `"${plain(c.name) || plain(c.id)}"${isRecord(c.settings) && plain(c.settings.actionKey) ? ` (${plain(c.settings.actionKey)})` : ""}`);
  // Shown in full, only what decides counts. Otherwise everything Clay shows does, and when it was last edited.
  const itself = whole ? null : read(["functions", "get", id]);
  return {
    unread: columns === undefined || itself === undefined,
    seen: whole ? sha256([canonical(without(data, new Set([...COUNTS, "updatedAt"])))]) : sha256([canonical(without([columns ?? null, itself ?? null], COUNTS))]),
    whole,
    vouch: names.length
      ? `${names.join(", ")}${does.length > names.length ? ` and ${does.length - names.length} more` : ""} ${does.length === 1 ? "sends nothing and changes nothing, as that column is" : "send nothing and change nothing, as those columns are"} set up now`
      : "nothing in it sends or changes anything, as it is set up now. Clay shows Greenware none of its columns",
  };
}

/** Whether a person declared this, as Clay shows it now, for every play or for this one. */
export const covers = (functions: readonly ReadOnlyFunction[], id: string, shown: Pick<Shown, "seen" | "whole" | "unread">, play: string): boolean =>
  !shown.unread && functions.some((x) => x.id === id && x.seen === shown.seen && (x.play === undefined ? shown.whole : x.play === play));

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
export const readOnlyCommand = (clientId: string, id: string, play?: string) => `gw client read-only ${clientId} ${id}${play ? ` --play ${play}` : ""}`;

/** Why nothing is declared while Clay can't be read: there is nothing to vouch for. */
export const noAnswer = (id: string) => new FactoryError(`Clay gave no answer about ${id}, so nobody can say what it does now and nothing was recorded. Run this again in a moment. If it keeps failing, gw doctor checks the client's Clay login`);

export interface Declared { id: string; name?: string; changed: boolean; /** The one play it holds for. */ play?: string; vouch?: string }

/**
 * Record that a table function or a Claygent only reads, as Clay shows it now, or with `revoke` take back every answer
 * about it. `play` is the play it is for, needed only when Clay doesn't show it in full. Refused inside a stage.
 */
export function declareReadOnly(f: Factory, clientId: string, given: string, o: { read: (args: string[]) => unknown; play?: string; note?: string; revoke?: boolean; by?: string }): Declared {
  refuseInStage("Saying that a function or an agent only reads");
  loadClient(f, clientId);
  const id = bareId(given.trim());
  if (id.startsWith("wf_")) throw new FactoryError(`${id} is a workflow function: Greenware reads its steps itself, so there is nothing to declare`);
  if (!/^[tc]_[A-Za-z0-9_-]+$/.test(id)) throw new FactoryError(`"${given}" isn't the id of a table function (t_abc123: gw client functions ${clientId} lists them) or of a Claygent (c_abc123: gw clay --client ${clientId} claygents list)`);
  const { functions, problem } = loadReadOnly(f, clientId);
  if (problem) throw new FactoryError(problem);
  // Only functions are in the catalog; a Claygent is named by its id.
  const catalog = id.startsWith("t_") ? namesOf(f, clientId) : null;
  const name = catalog?.get(id);
  const save = (next: ReadOnlyFunction[]) => writeSignedRecord(f, pathOf(f, clientId), READ_ONLY_FILE, { functions: next.sort((a, b) => a.id.localeCompare(b.id) || (a.play ?? "").localeCompare(b.play ?? "")) });
  if (o.revoke) {
    const had = functions.find((x) => x.id === id);
    if (had) save(functions.filter((x) => x.id !== id));
    return { id, ...(name ?? had?.name ? { name: name ?? had?.name } : {}), changed: !!had };
  }
  if (catalog && name === undefined) throw new FactoryError(`${id} isn't in ${clientId}'s function catalog. If it is new in Clay: gw client functions ${clientId}`);
  const shown = whatClayShows(id, o.read);
  if (shown.unread) throw noAnswer(id);
  if (!shown.whole && !o.play) throw new FactoryError(`Clay doesn't show everything ${id} does, so a change to it could go unseen and your word holds for one play. Say which: ${readOnlyCommand(clientId, id, "<play>")}`);
  const play = shown.whole ? undefined : o.play;
  const said = { id, ...(name ? { name } : {}), ...(play ? { play } : {}), vouch: shown.vouch };
  if (functions.some((x) => x.id === id && x.seen === shown.seen && x.play === play)) return { ...said, changed: false };
  const entry: ReadOnlyFunction = { id, ...(name ? { name } : {}), ...(o.note?.trim() ? { note: o.note.trim() } : {}), by: o.by ?? userInfo().username, at: nowIso(), seen: shown.seen, ...(play ? { play } : {}) };
  // An answer about what it was before says nothing any more; one for another play stays that play's.
  save([...functions.filter((x) => x.id !== id || (!!play && x.play !== undefined && x.play !== play)), entry]);
  return { ...said, changed: true };
}
