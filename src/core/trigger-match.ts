import type { Reading } from "./numbers.ts";
import { oneLine } from "./reasons.ts";
import { TRIGGER_BY_NEED, type TriggerNeed } from "./trigger-plan.ts";

/**
 * What starts the approved plan against what starts the draft (ORCHID-784): the trigger's type, the audience or signal it
 * listens to, and how often it runs. Those decide who enters a play and how many times.
 *
 * Each of them is the same, another one, or can't be told, and "the same" is only said of what was read on both sides.
 *
 * Pure: the plan's words and Clay's settings in, the comparison out. gate-block.ts gathers both and words the result.
 */

export interface PlannedStart {
  /** The name prereqs.json gives it. */
  name: string | null;
  type: string | null;
  /** The plan's sentence about it, on one line and whole. */
  says: string | null;
  /** The audience it runs on: its ids, and what to call it. Null when the plan doesn't say which. */
  on: { ids: string[]; label: string } | null;
}
export interface BuiltStart {
  id: string;
  /** The plan's name that Build signed it with. */
  name: string | null;
  type: string;
  /** The audience or signal, by id, and what to call it. */
  on: { id: string; label: string } | null;
  schedule: unknown;
  /** Its fixed numbers but the schedule's, such as how many records one run takes. */
  numbers: Reading[];
  /** How many records one pass of its schedule takes at most. */
  batch?: number;
}

/** One thing that isn't known to be the same. `unclear`: one side doesn't say, or can't be read. */
export interface Unlike { what: "type" | "source" | "period"; is: "other" | "unclear"; planned: string; built: string }
export interface StartPair { plan: PlannedStart; step: BuiltStart; unlike: Unlike[]; /** Hours between two starts, where both sides say and only that differs. */ pace?: { planned: number; built: number } }
export interface StartMatch { pairs: StartPair[]; added: BuiltStart[]; dropped: PlannedStart[] }

// ---------------------------------------------------------------------------------------------------------------------
// How often

// A month is its average, so "every month" and "every 30 days" stay two things.
export const HOURS = { minute: 1 / 60, hour: 1, day: 24, week: 168, month: 730, quarter: 2190, year: 8760 } as const;
const SIMPLE: Record<string, number> = { "fifteen-minutes": 0.25, hourly: HOURS.hour, daily: HOURS.day, weekly: HOURS.week, monthly: HOURS.month, quarterly: HOURS.quarter };
const CUSTOM: Record<string, number> = { hours: HOURS.hour, days: HOURS.day, weeks: HOURS.week, months: HOURS.month };
/** What a schedule may hold. With anything else in it, how often it runs isn't known. */
const KNOWN = new Set(["periodUnit", "startDate", "timezone", "endDate", "customPeriodType", "customPeriodInterval", "timesOfDay", "daysOfWeek", "daysOfMonth"]);

const isRecord = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);

/** The hours between two starts of a Clay schedule, on average. Null when it can't be told. */
export function builtPace(schedule: unknown): number | null {
  const value = isRecord(schedule) && isRecord(schedule.value) ? schedule.value : null;
  if (!value || !isRecord(schedule) || Object.keys(value).some((k) => !KNOWN.has(k))) return null;
  if (schedule.recurrenceType === "simple") return SIMPLE[String(value.periodUnit)] ?? null;
  if (schedule.recurrenceType !== "custom") return null;
  const [type, every] = [String(value.customPeriodType), value.customPeriodInterval ?? 1];
  const unit = CUSTOM[type];
  if (!unit || typeof every !== "number" || !Number.isInteger(every) || every < 1) return null;
  const several = (key: string) => (Array.isArray(value[key]) ? new Set(value[key] as unknown[]).size : 0) || 1;
  const times = several("timesOfDay");
  if (type === "hours" && times > 1) return null;
  return (unit * every) / (times * (type === "weeks" ? several("daysOfWeek") : type === "months" ? several("daysOfMonth") : 1));
}

const TIMES: Record<string, number> = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, fifteen: 15, thirty: 30 };
const COUNT = `\\d+|${Object.keys(TIMES).join("|")}`;
const count = (w: string) => TIMES[w] ?? Number(w);
const LY: Record<string, number> = { hourly: HOURS.hour, daily: HOURS.day, nightly: HOURS.day, weekly: HOURS.week, fortnightly: 2 * HOURS.week, monthly: HOURS.month, quarterly: HOURS.quarter, yearly: HOURS.year, annually: HOURS.year };
const DAY = "(?:mon|tues|wednes|thurs|fri|satur|sun)day";
const UNIT = "minute|hour|day|week|month|quarter|year";
/** One time of day, and where. A second one is another start. */
const CLOCK = "(?:at )?(?:\\d{1,2}:\\d{2}(?: ?[ap]m)?|\\d{1,2} ?[ap]m)(?: (?:[a-z]+/[a-z_]+|utc|gmt|[ecmp][sd]?t))?";
/** How often, in the whole of a phrase. Each is one way of saying it that leaves nothing open; what isn't here can't be told. */
const FORMS: [RegExp, (m: RegExpExecArray) => number][] = [
  [new RegExp(`^(${Object.keys(LY).join("|")})$`), (m) => LY[m[1]!]!],
  [new RegExp(`^(?:every|each) (${UNIT})$`), (m) => HOURS[m[1] as keyof typeof HOURS]],
  [/^(?:every|each) (?:morning|evening|night)$/, () => HOURS.day],
  [new RegExp(`^every (${COUNT}) (${UNIT})s$`), (m) => count(m[1]!) * HOURS[m[2] as keyof typeof HOURS]],
  [/^every other (day|week|month)$/, (m) => 2 * HOURS[m[1] as keyof typeof HOURS]],
  [/^(?:(?:every|each) (?:weekday|workday|working day|business day)|(?:on )?(?:weekdays|workdays|working days|business days))$/, () => HOURS.week / 5],
  [new RegExp(`^(?:(?:every|each) ${DAY}(?: and ${DAY})*|(?:on )?${DAY}s(?: and ${DAY}s)*|weekly on ${DAY}s?)$`), (m) => HOURS.week / new Set(m[0].match(new RegExp(DAY, "g"))).size],
  [/^monthly on the \d{1,2}(?:st|nd|rd|th)$/, () => HOURS.month],
  [/^once (?:an?|per|each|every) (hour|day|week|month|quarter|year)$/, (m) => HOURS[m[1] as keyof typeof HOURS]],
  [new RegExp(`^(?:(twice)|(${COUNT}) times) (?:an?|per|each|every) (day|week|month|quarter|year)$`), (m) => HOURS[m[3] as keyof typeof HOURS] / (m[1] ? 2 : count(m[2]!))],
];
const formOf = (phrase: string): number | null => { for (const [at, hours] of FORMS) { const m = at.exec(phrase); if (m) return hours(m); } return null; };

/** What else a sentence about a trigger says, each in a form that has nothing to do with how often. */
const ASIDE = [
  // The audience, by its name in quotes or its id.
  /(?:\b(?:on|over|for|from|watching|of)\s+)?(?:\b(?:the|a|its)\s+)?(?:\b(?:saved|source)\s+)?(?:\b(?:segment|audience)\s+)?(?:"[^"]*"|“[^”]*”|`[^`]*`|\baudseg_\w+)(?:\s+(?:segment|audience)\b)?/g,
  // How many one run takes, which is compared as the number it is.
  /\b(?:in )?(?:batch(?:es)? of|batch size|max|at most|up to) \d[\d,]*(?: (?:records|rows|companies|people|accounts|contacts))?(?: (?:at a time|(?:per|a|each) (?:run|batch)))?(?=\s*(?:[,;.()]|$))/g,
  /\bone run per (?:record|row|company|person|account|contact)\b/g,
];

/**
 * The hours between two starts by a plan's sentence, only when all of it is read: what is left without the trigger's
 * type, its audience and its batch size is one known form, with at most one time of day. `unclear`: something else is
 * left over. Null when nothing is.
 */
export function plannedPace(sentence: string): number | "unclear" | null {
  let text = oneLine(sentence);
  for (const t of types()) text = text.replace(new RegExp(`(?<![\\w-])${t}(?![\\w-])`, "g"), ",");
  for (const at of ASIDE) text = text.replace(new RegExp(at.source, "gi"), ",");
  const parts = text.toLowerCase().split(/[,;()]|\.(?=\s|$)/).map((x) => x.trim()).filter(Boolean);
  if (!parts.length) return null;
  const at = new RegExp(`^(?:(.*?) )?(${CLOCK})$`);
  let clocks = 0;
  const forms = parts.flatMap((part) => {
    const timed = at.exec(part);
    if (timed) clocks++;
    const said = timed ? timed[1] ?? "" : part;
    return said ? [said] : [];
  });
  if (clocks > 1 || !forms.length || forms.length > 2) return "unclear";
  const hours = forms.map(formOf);
  if (hours.some((x) => x === null)) return "unclear";
  // "weekly, Mondays" says one thing twice. Any other two are two schedules, or can't be told from them.
  if (forms.length === 2 && !(forms.includes("weekly") && forms.some((x) => new RegExp(`${DAY}s?$`).test(x)) && hours[0] === hours[1])) return "unclear";
  return hours[0]!;
}

/** `every week`, `every 3 days`, `5 times a week`. */
export function often(hours: number): string {
  for (const unit of ["year", "quarter", "month", "week", "day", "hour", "minute"] as const) {
    const n = hours / HOURS[unit];
    if (Math.abs(n - Math.round(n)) < 1e-6 && n > 0.5 && (unit !== "minute" || hours < 1) && (unit !== "hour" || hours <= 24)) return `every ${Math.round(n) === 1 ? unit : `${Math.round(n)} ${unit}s`}`;
  }
  const unit = (["day", "week", "month"] as const).find((u) => hours < HOURS[u] && Number.isInteger(Math.round((HOURS[u] / hours) * 1e6) / 1e6));
  return unit ? `${Math.round(HOURS[unit] / hours)} times a ${unit}` : `about every ${Math.round(hours)} hours`;
}

// ---------------------------------------------------------------------------------------------------------------------
// One trigger against the other

export const onSchedule = (type: string | null) => !!type && /scheduled$/.test(type);
/** Triggers whose settings say what starts them, in a way Greenware doesn't compare: a search, a table, a form, a signal, a sequence. */
const HAS_SOURCE = new Set(["action_source_scheduled", "clay_table", "ad_lead_form", "reps_sequence", "audience_signal"]);
/** Triggers that hold nothing about who enters: somebody else sends or picks the records, or a clock ticks. */
const NO_SOURCE = new Set(["webhook", "csv_upload", "manual", "scheduled"]);

function unlike(p: PlannedStart, b: BuiltStart): Pick<StartPair, "unlike" | "pace"> {
  const out: Unlike[] = [];
  if (p.type !== b.type) out.push({ what: "type", is: p.type ? "other" : "unclear", planned: p.type ?? "the plan doesn't say what kind", built: b.type });
  if (!HAS_SOURCE.has(b.type) && !NO_SOURCE.has(b.type)) {
    const planned = p.on ? p.on.label : "the plan doesn't say which audience";
    if (!b.on) out.push({ what: "source", is: "unclear", planned, built: "the draft names no audience" });
    else if (!p.on || !p.on.ids.length) out.push({ what: "source", is: "unclear", planned, built: b.on.label });
    else if (!p.on.ids.includes(b.on.id)) out.push({ what: "source", is: "other", planned, built: b.on.label });
    else if (p.on.ids.length > 1) out.push({ what: "source", is: "unclear", planned, built: b.on.label });
  } else if (!NO_SOURCE.has(b.type)) {
    // A signal is known by its id, once the to-do that made it has one.
    if (!(b.on && p.on?.ids.length === 1 && p.on.ids[0] === b.on.id)) {
      const other = !!b.on && !!p.on?.ids.length && !p.on.ids.includes(b.on.id);
      out.push({ what: "source", is: other ? "other" : "unclear", planned: p.on?.label ?? "Greenware can't match the plan's words", built: b.on?.label ?? "it doesn't read what the draft's trigger listens to" });
    }
  }
  let pace: StartPair["pace"];
  if (onSchedule(b.type) || b.schedule || (onSchedule(p.type) && p.type === b.type)) {
    const [was, is] = [plannedPace(p.says ?? ""), builtPace(b.schedule)];
    const words = { planned: typeof was === "number" ? often(was) : was === "unclear" ? "Greenware can't read how often in the plan's words" : "the plan doesn't say how often", built: is !== null ? often(is) : b.schedule ? "a schedule Greenware can't read" : "the draft has no schedule" };
    if (typeof was !== "number" || is === null) out.push({ what: "period", is: "unclear", ...words });
    else if (Math.abs(was - is) > 1e-6) {
      out.push({ what: "period", is: "other", ...words });
      pace = { planned: was, built: is };
    }
  }
  return { unlike: out, ...(pace && out.length === 1 ? { pace } : {}) };
}

/** Every trigger of the draft with the planned one it was built for: by the name Build signed it with, by a type only one of each has, then the last one left on each side. */
export function matchStarts(planned: readonly PlannedStart[], built: readonly BuiltStart[]): StartMatch {
  const [left, now] = [[...planned], [...built]];
  const pairs: StartPair[] = [];
  const pair = (p: PlannedStart, b: BuiltStart) => { left.splice(left.indexOf(p), 1); now.splice(now.indexOf(b), 1); pairs.push({ plan: p, step: b, ...unlike(p, b) }); };
  for (const b of built) { const of = b.name ? left.filter((p) => p.name === b.name) : []; if (of.length === 1) pair(of[0]!, b); }
  for (const b of [...now]) {
    const of = left.filter((p) => p.type === b.type);
    if (of.length === 1 && now.filter((x) => x.type === b.type).length === 1) pair(of[0]!, b);
  }
  if (left.length === 1 && now.length === 1) pair(left[0]!, now[0]!);
  return { pairs, added: now, dropped: left };
}

// ---------------------------------------------------------------------------------------------------------------------
// The plan's side

export interface StartsInput {
  /** prereqs.json's triggers. */
  declared: readonly { name: string; need?: string; type: string }[];
  /** The plan's sentences that start with "Trigger". */
  sentences: readonly string[];
  /** The types of the trigger rows in the plan's table. */
  rows: readonly string[];
  /** The audiences the plan runs on: `label` as it calls each. */
  sources: readonly { ids: string[]; label: string }[];
  /** The signals the plan has made, with their ids once they exist. */
  signals?: readonly { ids: string[]; label: string }[];
}

const types = () => [...new Set(Object.values(TRIGGER_BY_NEED as Record<TriggerNeed, { type: string }>).map((x) => x.type))].sort((a, b) => b.length - a.length);
const typeIn = (text: string): string | null => types().find((t) => new RegExp(`(?<![\\w-])${t}(?![\\w-])`).test(text)) ?? null;
const same = (a: string, b: string) => oneLine(a).toLowerCase() === oneLine(b).toLowerCase();

export function plannedStarts({ declared, sentences, rows, sources, signals = [] }: StartsInput): PlannedStart[] {
  const said = sentences.map((x) => oneLine(x).replace(/^\W*trigger[*_`]*\s*:?\s*/i, "").replace(/`/g, ""));
  const named = declared.length ? declared.map((d) => ({ name: d.name as string | null, type: d.type as string | null }))
    : (said.length ? said.map(typeIn) : rows.map((r) => typeIn(r))).map((type) => ({ name: null, type }));
  const free = new Set(said);
  const take = (of: string[]) => { if (of.length !== 1) return null; free.delete(of[0]!); return of[0]!; };
  const words = named.map((t) => (named.length === 1 && said.length === 1 ? take(said) : null));
  named.forEach((t, i) => { words[i] ??= t.name ? take([...free].filter((s) => s.toLowerCase().includes(t.name!.toLowerCase()) && (!typeIn(s) || typeIn(s) === t.type))) : null; });
  named.forEach((t, i) => { if (named.filter((x) => x.type === t.type).length === 1) words[i] ??= take([...free].filter((s) => typeIn(s) === t.type)); });
  return named.map((t, i): PlannedStart => {
    const says = words[i] ?? null;
    const from = t.type === "audience_signal" ? signals : sources;
    const quotes = [...(says ?? "").matchAll(/"([^"]+)"|“([^”]+)”/g)].map((m) => (m[1] ?? m[2])!);
    const named = from.filter((s) => quotes.some((q) => same(q, s.label)) || s.ids.some((id) => (says ?? "").includes(id)));
    // A name that no audience of the plan has isn't known to be one of them.
    const asked = quotes.length && t.type !== "audience_signal" ? { ids: [], label: `"${quotes[0]}"` } : null;
    const label = (s: { ids: string[]; label: string }) => `"${s.label}"${s.ids[0] && s.ids[0] !== s.label ? ` (${s.ids[0]})` : ""}`;
    const on = named.length ? { ids: named.flatMap((s) => s.ids), label: named.map(label).join(" or ") }
      : asked ?? (from.length ? { ids: from.flatMap((s) => s.ids), label: from.map(label).join(" or ") } : null);
    return { name: t.name, type: t.type ?? (says ? typeIn(says) : null), says, on };
  });
}
