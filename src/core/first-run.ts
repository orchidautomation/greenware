import type { Factory } from "./factory.ts";
import { goLiveEdits, goLiveTriggers, signedTriggerNames } from "./golive.ts";
import type { PlayRef } from "./play.ts";
import { oneLine } from "./reasons.ts";
import { snapshotOf } from "./snapshot.ts";
import { TRIGGER_BY_NEED } from "./trigger-plan.ts";

/**
 * What publishing starts, by the triggers' own settings with golive.md's edits in (ORCHID-799): nothing until a date, or
 * what sets a run off from then on. The one place that words it, for the gates, the published lines and the to-dos.
 *
 * It says what a setting holds and never what Clay will do with it: a start date far ahead is a setting nobody has seen
 * Clay wait for.
 */

export interface FirstRun {
  type: string;
  /** `later`: its schedule starts on `date`. `due`: that has passed, or is within a day. `hand`: a person starts each run. `each`: something from outside does. `unknown`: its settings don't say. */
  starts: "later" | "due" | "hand" | "each" | "unknown";
  /** Its start date as it stands, `2099-01-05`, with its time zone. */
  date?: string;
  /** More than a year ahead. */
  far?: true;
}

const DAY = 86_400_000;
const isRecord = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const HAND = new Set(["manual", "audience_manual", "csv_upload"]);

/** What one run of a trigger type is for: `one run per member per scheduled pass`. Null for a type Greenware doesn't know. */
export const runFor = (type: string): string | null => Object.values(TRIGGER_BY_NEED).find((r) => r.type === type)?.cost ?? null;

export function firstRun(type: string, schedule: unknown, now: Date): FirstRun {
  if (HAND.has(type)) return { type, starts: "hand" };
  if (!/scheduled$/.test(type)) return { type, starts: runFor(type) ? "each" : "unknown" };
  const value = isRecord(schedule) && isRecord(schedule.value) ? schedule.value : null;
  const start = typeof value?.startDate === "string" ? /^(\d{4}-\d{2}-\d{2})(?:[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(value.startDate.trim()) : null;
  const at = start ? Date.parse(`${start[1]}T00:00:00Z`) : NaN;
  if (!start || Number.isNaN(at)) return { type, starts: "unknown" };
  const zone = typeof value!.timezone === "string" && /^[\w+-]+(?:\/[\w+-]+)*$/.test(value!.timezone) ? ` (${value!.timezone})` : "";
  const ahead = at - now.getTime();
  // Within a day the time zone decides, so it isn't called later.
  return { type, starts: ahead > DAY ? "later" : "due", date: `${start[1]}${zone}`, ...(ahead > 366 * DAY ? { far: true as const } : {}) };
}

/** Of the draft that goes live. Null when golive.md or the snapshot can't say. */
export function firstRuns(f: Factory, play: PlayRef, now = new Date()): FirstRun[] | null {
  const snap = snapshotOf(f, play);
  const edits = goLiveEdits(f, play);
  if (!snap || typeof edits === "string") return null;
  return goLiveTriggers(snap, edits, signedTriggerNames(snap)).map((t) => firstRun(t.type, t.settings.scheduleConfig, now));
}

/** The date before which none of them starts a run, by their settings. Null when one may, or can't be told. */
export function nothingBefore(runs: readonly FirstRun[]): string | null {
  const later = runs.filter((r) => r.starts === "later").sort((a, b) => a.date!.localeCompare(b.date!));
  return later.length && runs.every((r) => r.starts === "later" || r.starts === "hand") ? later[0]!.date! : null;
}

const each = (r: FirstRun) => `${oneLine(r.type)}: ${runFor(r.type)}`;

/** What publishing starts, in one line. `sure`: the settings say it. Null without a trigger. */
export function publishStarts(runs: readonly FirstRun[]): { text: string; sure: boolean } | null {
  if (!runs.length) return null;
  const date = nothingBefore(runs);
  const its = runs.length === 1 ? "its trigger's settings" : `the settings of its ${runs.length} triggers`;
  if (date) {
    return { sure: true, text: `Publishing starts nothing, by ${its}: the first run would be on ${date} or later. What would start it earlier: changing that date in Clay and publishing, or running it by hand${runs.some((r) => r.far) ? ". That is what the setting says; Greenware hasn't tested how Clay treats a start date this far ahead" : ""}` };
  }
  if (runs.every((r) => r.starts === "hand")) return { sure: true, text: `Publishing starts nothing, by ${its}: a person starts each run` };
  const parts = [
    ...runs.filter((r) => r.starts === "each").map((r) => `it runs from then on (${each(r)})`),
    ...runs.filter((r) => r.starts === "due").map((r) => `its schedule is on from then: its start date is ${r.date}`),
    ...runs.filter((r) => r.starts === "later").map((r) => `its schedule starts on ${r.date}`),
    ...runs.filter((r) => r.starts === "hand").map((r) => `a person can start it (${oneLine(r.type)})`),
    ...(runs.some((r) => r.starts === "unknown") ? [`Greenware can't tell from ${its} when the first run would be, so it may start at once`] : []),
  ];
  return { sure: !runs.some((r) => r.starts === "unknown"), text: `Publishing turns it on: ${[...new Set(parts)].join("; ")}` };
}
