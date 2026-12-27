import { isDeepStrictEqual } from "node:util";
import { changesCall, editLine, type GoLiveEdit, isRunMode, runModeSetBy, show } from "./golive.ts";

/**
 * What golive.md changes after Gate B, in words a person can decide on (ORCHID-784): which setting, from what to what,
 * and whether it may change how much a run does, because the measured cost is then for a setting that never goes live.
 * All of it goes by the path the edit changes and its two values. A step's name says nothing about either.
 */
export interface GoLiveChange {
  /** The edit as golive.md and Gate B's report write it. */
  raw: string;
  /** `changes the limit of "Find companies" from 10 to 500`: always the field, its old value and its new one. */
  says: string;
  /** It sets the run mode, by its path or in the value it replaces. */
  runMode: boolean;
  /** It changes something besides the run mode. */
  other?: boolean;
  /** It changes what a step calls, so nothing tested shows what it does. */
  call: boolean;
  /**
   * How much a run does, or how often it runs, changes: by a setting that is known to say so, and by nothing else. `ratio`
   * only for one number that caps what a step takes. `looser`: a score or a filter that asks for less, so more may pass it.
   */
  volume: { ratio: number | null; tested: string; live: string; looser?: true } | null;
}

/** A setting that says how much a step takes, by its own name in whole words: "account id" counts nothing. */
const HOW_MUCH = /\blimits?\b|\bmax(?:imum)?\b|\bcap\b|\bbatch(?:es)?\b|\b(?:page|chunk|sample) size\b|\btop(?: [kn])?$|\bquantity\b|\b(?:rows?|records?|results?|leads?|contacts?|items?|people|compan(?:y|ies)|accounts?|runs?|seeds?) (?:count|limit|quantity)\b|\b(?:number|count) of (?:rows|records|results|leads|contacts|items|people|companies|accounts|runs|seeds)\b|\bper (?:run|seed|day|week|month|account|company|search|page|batch)\b/i;
const NAMES_ONE = /\b(?:ids?|code|phone|zip|name|url|key|type|date)$/i;
/** What a record has to reach to go on. */
const PASSES = /\bthreshold\b|\bcut ?off\b|\bmin(?:imum)?\b|\bscore\b/i;
/** What decides which records go on, by the setting's own name. */
const FILTERS = /\b(?:filters?|criteria|exclu\w*|suppress\w*|block ?list|deny ?list|conditions?)\b/i;
/** Something that keeps records or people out, and the word that turns it off. */
const KEEPS_OUT = /\b(?:suppress\w*|exclu\w*|opt(?:ed)? ?outs?|unsubscrib\w*|consent\w*|approv\w*|dedup\w*|filters?|do not (?:contact|call|e ?mail)|block ?list|checks?)\b/i;
const TURNS_OFF = /\b(?:skip\w*|bypass\w*|ignor\w*|disabl\w*|without|no|off|include (?:suppressed|excluded|unsubscribed))\b/i;
const HOW_OFTEN = /schedule|period|interval|cron|times? of day|frequency|recurrence/i;
const WHEN = /start date|end date|timezone/i;
const WHO = /segment id|audience id/i;

const words = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").toLowerCase();
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const asNumber = (v: unknown): number | null => (typeof v === "number" ? v : typeof v === "string" && /^\d+(?:\.\d+)?$/.test(v.trim()) ? Number(v) : null);
const numberIn = (v: unknown): number | null => asNumber(v) ?? (isRecord(v) && Object.keys(v).every((k) => k === "batchSize" || k === "type" || k === "value") ? asNumber(v.batchSize ?? v.value) : null);
const unset = (v: unknown) => v === null || v === undefined;
/** An object's own values with their names: `frequency daily, end date 2027-01-31`. */
const leaves = (v: unknown, name = ""): string[] =>
  Array.isArray(v) ? v.flatMap((x) => leaves(x, name)) : isRecord(v) ? Object.entries(v).flatMap(([k, x]) => leaves(x, k === "value" ? name : words(k))) : [`${name ? `${name} ` : ""}${unset(v) ? "none" : v}`];
const plain = (v: unknown) => (isRecord(v) && numberIn(v) === null && leaves(v).length ? leaves(v).join(", ") : unset(v) ? "none" : numberIn(v) !== null ? numberIn(v)!.toLocaleString("en-US") : typeof v === "string" ? `"${v}"` : show(v));

/** The words of a path that name something, the last first: a rule's `condition.items.0.value` names nothing itself, and its first part does. */
const nameIn = (path: readonly string[]) => [...path].reverse().find((k) => !/^(?:value|static|candidates|rules|items|condition|tools|\d+|.* config)$/.test(k)) ?? path[0]?.replace(/ config$/, "") ?? "value";

/** Every number a value holds, by the path it stands at, but for the run mode's. */
function numbers(v: unknown, path: readonly string[]): Map<string, { path: readonly string[]; n: number }> {
  const n = asNumber(v);
  if (n !== null) return new Map([[path.join("\u0000"), { path, n }]]);
  if (Array.isArray(v) || isRecord(v)) return new Map(Object.entries(v).flatMap(([k, x]) => (isRunMode(k) ? [] : [...numbers(x, [...path, words(k)])])));
  return new Map();
}

/** What the numbers an edit moves say of how much passes: a known limit that moves, or a bar that is lower or gone. */
function moved(path: readonly string[], from: unknown, to: unknown): { caps: boolean; looser: boolean } {
  const [was, now] = [numbers(from, path), numbers(to, path)];
  const all = [...new Set([...was.keys(), ...now.keys()])].map((k) => ({ path: (was.get(k) ?? now.get(k))!.path, was: was.get(k)?.n, now: now.get(k)?.n })).filter((x) => x.was !== x.now);
  const bar = (p: readonly string[]) => PASSES.test(nameIn(p)) || /^rules conditional\b/.test(p[0] ?? "");
  return {
    caps: all.some((x) => HOW_MUCH.test(nameIn(x.path)) && !NAMES_ONE.test(nameIn(x.path))),
    looser: all.some((x) => bar(x.path) && x.was !== undefined && (x.now === undefined || x.now < x.was)),
  };
}

const isOn = (v: unknown): boolean | null => (typeof v === "boolean" ? v : typeof v === "string" && /^(?:true|yes|on|false|no|off)$/i.test(v.trim()) ? /^(?:true|yes|on)$/i.test(v.trim()) : null);
/** How much a value holds: nothing in an empty list, and each value of a full one. */
const filled = (v: unknown): number => (unset(v) || v === "" ? 0 : Array.isArray(v) ? v.reduce((n: number, x) => n + filled(x), 0) : isRecord(v) ? Object.values(v).reduce((n: number, x) => n + filled(x), 0) : 1);

/** An edit after which less is kept out: a filter with less in it, or a switch that turns a check off. */
function opensUp(path: readonly string[], from: unknown, to: unknown): boolean {
  const field = path.join(" ");
  const now = isOn(to);
  if (now !== null && isOn(from) !== now && KEEPS_OUT.test(field)) return now === TURNS_OFF.test(field);
  return FILTERS.test(field) && now === null && filled(to) < filled(from);
}

/** A value without the run modes in it. */
const besidesMode = (v: unknown): unknown => (Array.isArray(v) ? v.map(besidesMode) : isRecord(v) ? Object.fromEntries(Object.entries(v).flatMap(([k, x]) => (isRunMode(k) ? [] : [[k, besidesMode(x)]]))) : v ?? null);

export function goLiveChange(e: GoLiveEdit): GoLiveChange {
  const t = e.target;
  const path = e.path.map(words);
  const key = nameIn(path).replace(/^rules conditional$/, "rule");
  const where = t.kind === "node" ? `"${t.name}"` : `the ${words(t.triggerType)} trigger${t.name ? ` "${t.name}"` : ""}`;
  const mode = e.path.some(isRunMode);
  const [from, to] = [numberIn(e.from), numberIn(e.to)];
  const field = path.join(" ");
  const { caps, looser: lower } = mode ? { caps: false, looser: false } : moved(path, e.from, e.to);
  const looser = lower || (!mode && opensUp(path, e.from, e.to));
  const often = !mode && t.kind === "trigger" && !(WHEN.test(key) && !HOW_OFTEN.test(key)) && (HOW_OFTEN.test(field) || WHO.test(field));
  const says = unset(e.to) && !unset(e.from) ? `removes the ${key} of ${where}, tested at ${plain(e.from)}`
    : unset(e.from) ? `sets the ${key} of ${where} to ${plain(e.to)}, tested with none`
    : `${mode ? "switches" : "changes"} the ${key} of ${where} from ${plain(e.from)} to ${plain(e.to)}`;
  return {
    raw: editLine(e), says, runMode: runModeSetBy(e).length > 0, other: !mode && !isDeepStrictEqual(besidesMode(e.from), besidesMode(e.to)), call: !mode && changesCall(e),
    volume: caps || often || looser ? { ratio: caps && t.kind === "node" && from && to ? to / from : null, tested: plain(e.from), live: plain(e.to), ...(looser && !caps && !often ? { looser: true as const } : {}) } : null,
  };
}
