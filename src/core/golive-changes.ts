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
  /** It changes what a step calls, so nothing tested shows what it does. */
  call: boolean;
  /** How much a run does, or how often it runs, changes. `ratio` only for one number that caps what a step takes. */
  volume: { ratio: number | null; tested: string; live: string } | null;
  /** A number other than the run mode grows, or its limit goes, and the field doesn't say what it counts. */
  grows: boolean;
}

const HOW_MUCH = /batch|limit|\bmax|\bcap\b|count\b|\btop\b|size|quantity|\brows?\b|records?\b|\bper\b/i;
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

/** Every number a value holds, by where it stands, but for the run mode's. */
function numbers(v: unknown, at = ""): Map<string, number> {
  const n = asNumber(v);
  if (n !== null) return new Map([[at, n]]);
  if (Array.isArray(v) || isRecord(v)) return new Map(Object.entries(v).flatMap(([k, x]) => (isRunMode(k) ? [] : [...numbers(x, `${at}.${k}`)])));
  return new Map();
}
/** A number that is higher once live, one that wasn't there in tests, or one that went and may have been a limit. */
function anyGrows(from: unknown, to: unknown): boolean {
  const [was, now] = [numbers(from), numbers(to)];
  return [...now].some(([k, n]) => !was.has(k) || n > was.get(k)!) || [...was.keys()].some((k) => !now.has(k));
}

export function goLiveChange(e: GoLiveEdit): GoLiveChange {
  const t = e.target;
  const path = e.path.map(words);
  // `rulesConditionalConfig.rules.0.condition.items.0.value` names nothing itself: its first part does.
  const key = [...path].reverse().find((k) => !/^(?:value|static|candidates|rules|items|condition|tools|\d+|.* config)$/.test(k)) ?? path[0]?.replace(/ config$/, "") ?? "value";
  const where = t.kind === "node" ? `"${t.name}"` : `the ${words(t.triggerType)} trigger${t.name ? ` "${t.name}"` : ""}`;
  const mode = e.path.some(isRunMode);
  const [from, to] = [numberIn(e.from), numberIn(e.to)];
  const field = path.join(" ");
  const caps = !mode && HOW_MUCH.test(field) && (from !== null || to !== null) && (from !== null || unset(e.from)) && (to !== null || unset(e.to));
  const often = !mode && t.kind === "trigger" && !(WHEN.test(key) && !HOW_OFTEN.test(key)) && (HOW_OFTEN.test(field) || WHO.test(field));
  const says = unset(e.to) && !unset(e.from) ? `removes the ${key} of ${where}, tested at ${plain(e.from)}`
    : unset(e.from) ? `sets the ${key} of ${where} to ${plain(e.to)}, tested with none`
    : `${mode ? "switches" : "changes"} the ${key} of ${where} from ${plain(e.from)} to ${plain(e.to)}`;
  return {
    raw: editLine(e), says, runMode: runModeSetBy(e).length > 0, call: !mode && changesCall(e),
    volume: caps || often ? { ratio: caps && t.kind === "node" && from && to ? to / from : null, tested: plain(e.from), live: plain(e.to) } : null,
    grows: !mode && !caps && !often && anyGrows(e.from, e.to),
  };
}
