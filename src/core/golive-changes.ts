import { changesCall, editLine, type GoLiveEdit, RUN_MODE, show } from "./golive.ts";

/**
 * What golive.md changes after Gate B, in words a person can decide on (ORCHID-784): which setting, from what to what,
 * and whether it changes how much a run does, because the measured cost is then for a setting that never goes live.
 */
export interface GoLiveChange {
  /** The edit as golive.md and Gate B's report write it. */
  raw: string;
  /** `raises "Find companies" limit from 10 to 500`. */
  says: string;
  runMode: boolean;
  /** It changes what a step calls, so nothing tested shows what it does. */
  call: boolean;
  /** How much a run does, or how often it runs, changes. `ratio` only for one number that caps what a step takes. */
  volume: { ratio: number | null; tested: string; live: string } | null;
}

const HOW_MUCH = /batch|limit|\bmax|\bcap\b|count|\btop\b|size|quantity|\brows?\b|records?\b|\bper\b/i;
const HOW_OFTEN = /schedule|period|interval|cron|times? of day|frequency|recurrence/i;
const WHEN = /start date|end date|timezone/i;
const WHO = /segment id|audience id/i;

const words = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").toLowerCase();
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const numberIn = (v: unknown): number | null =>
  typeof v === "number" ? v : typeof v === "string" && /^\d+(?:\.\d+)?$/.test(v.trim()) ? Number(v) : isRecord(v) && typeof v.batchSize === "number" ? v.batchSize : null;
const unset = (v: unknown) => v === null || v === undefined;
/** An object's own values with their names: `frequency daily, end date 2027-01-31`. */
const leaves = (v: unknown, name = ""): string[] =>
  Array.isArray(v) ? v.flatMap((x) => leaves(x, name)) : isRecord(v) ? Object.entries(v).flatMap(([k, x]) => leaves(x, k === "value" ? name : words(k))) : [`${name ? `${name} ` : ""}${unset(v) ? "none" : v}`];
const plain = (v: unknown) => (isRecord(v) && numberIn(v) === null && leaves(v).length ? leaves(v).join(", ") : unset(v) ? "none" : numberIn(v) !== null ? numberIn(v)!.toLocaleString("en-US") : typeof v === "string" ? `"${v}"` : show(v));

export function goLiveChange(e: GoLiveEdit): GoLiveChange {
  const t = e.target;
  const path = e.path.map(words);
  // `rulesConditionalConfig.rules.0.condition.items.0.value` names nothing itself: the node does.
  const key = [...path].reverse().find((k) => !/^(?:value|static|candidates|rules|items|condition|tools|\d+|.* config)$/.test(k)) ?? path[0]?.replace(/ config$/, "") ?? "value";
  const where = t.kind === "node" ? `"${t.name}"` : `the ${words(t.triggerType)} trigger${t.name ? ` "${t.name}"` : ""}`;
  const runMode = RUN_MODE.test(e.path.join(".")) || (t.kind === "node" && RUN_MODE.test(t.name));
  const [from, to] = [numberIn(e.from), numberIn(e.to)];
  const named = `${path.join(" ")} ${t.kind === "node" ? words(t.name) : ""}`;
  const caps = !runMode && HOW_MUCH.test(named) && (from !== null || to !== null) && (from !== null || unset(e.from)) && (to !== null || unset(e.to));
  const often = !runMode && t.kind === "trigger" && !(WHEN.test(key) && !HOW_OFTEN.test(key)) && (HOW_OFTEN.test(named) || WHO.test(named));
  const verb = caps ? (to === null || (from !== null && to > from) ? "raises" : "lowers") : "changes";
  const says = runMode ? `switches the run mode from ${plain(e.from)} to ${plain(e.to)}`
    : caps && to === null ? `removes the ${key} of ${where}, tested at ${plain(e.from)}`
    : caps && from === null ? `sets the ${key} of ${where} to ${plain(e.to)}, tested with none`
    : isRecord(e.to) && unset(e.from) ? `sets the ${key} of ${where} to ${plain(e.to)}, tested with none`
    : `${verb} the ${key} of ${where} from ${plain(e.from)} to ${plain(e.to)}`;
  return {
    raw: editLine(e), says, runMode, call: !runMode && changesCall(e),
    volume: caps || often ? { ratio: caps && t.kind === "node" && from && to ? to / from : null, tested: plain(e.from), live: plain(e.to) } : null,
  };
}
