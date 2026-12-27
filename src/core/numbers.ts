import { oneLine } from "./reasons.ts";

/**
 * The fixed numbers of a built step against the numbers in the plan's sentence for it (ORCHID-784): a limit, a maximum, a
 * count, a wait, a score.
 *
 * A match is claimed in one case: the sentence names one number, the step's settings hold one, and they are equal in value
 * and unit. Everything else is shown beside the plan's words. With several on either side nothing says which is which.
 *
 * Only settings that hold a value count: never an id, a key, a package, a reference, code or a text. A value that isn't
 * read as a number but could be one is said as it stands.
 *
 * Pure: a node as Clay answers it, or a sentence, in; numbers out.
 */

export interface Reading {
  /** The setting it stands in, as words: `limit`, `batch size`. */
  of: string;
  /** Null when it isn't read as a number and could be one: `raw` has it as it stands. */
  value: number | null;
  unit?: Unit;
  raw?: string;
}
/** `loose`: "one", or "a day", which is seldom a setting, so nothing has to be built for it. It never makes a match beside another number. */
export interface Said { value: number; unit?: Unit; percent?: true; loose?: true }
type Unit = "millisecond" | "second" | "minute" | "hour" | "day" | "week" | "month";

const SECONDS: Record<Unit, number> = { millisecond: 0.001, second: 1, minute: 60, hour: 3600, day: 86_400, week: 604_800, month: 2_628_000 };
const UNITS: [Unit, string][] = [["millisecond", "milliseconds?|millis|ms"], ["second", "seconds?|secs?|s"], ["minute", "minutes?|mins?"], ["hour", "hours?|hrs?|h"], ["day", "days?|d"], ["week", "weeks?|w"], ["month", "months?"]];
const ANY = UNITS.map(([, words]) => words).join("|");
const unitOf = (word: string | undefined): Unit | undefined => (word ? UNITS.find(([, words]) => new RegExp(`^(?:${words})$`, "i").test(word))?.[0] : undefined);

export const keyWords = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_|.-]+/g, " ").trim().toLowerCase();
/** The sorts of places a step can send to or read from. */
export const CLASSES = ["channel", "campaign", "sequence", "list", "segment", "audience", "table", "spreadsheet", "sheet", "object", "pipeline", "board", "project", "database"] as const;

const isRecord = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
/** What a node holds that sets nothing: its wiring, its place on the canvas, its texts and the shape of its inputs. */
const NO_SETTING = new Set(["id", "nodeId", "workflowId", "name", "nodeType", "incomingEdges", "outgoingEdges", "edges", "position", "inputSchema", "outputSchema", "code", "createdAt", "updatedAt", "nodeGroupId", "hash", "retryConfig", "dataPath"]);
/** Keys that say how a value is held, not what it is. */
const HOLDER = /^(?:\d+|value|values|static|candidates|items|entries|tools|rules|condition|config|nodeConfig|(?:merge)?inputMappingConfig|rulesConditionalConfig)$/i;
/** A value under such a key is somebody's or something's id, unless the key says that it counts or limits: `max rows per table`. */
const ID = new RegExp(`\\b(?:ids?|keys?|uuid|version|${CLASSES.join("|")})$`);
const MEASURE = /\b(?:max\w*|min\w*|limit|cap|count|size|number|total|per|top|rate|threshold|score)\b/;
/** Written for somebody to read: what a number in it is, isn't told here. */
const TEXT = /\b(?:text|message|body|subject|title|prompt|content|note|description|html|label|name|comment)$/;
const isId = (words: string) => ID.test(words) && !MEASURE.test(words);
const NUMBER = new RegExp(`^[$€£]?\\s*(-?\\d[\\d,]*(?:\\.\\d+)?)\\s*(?:(%|k)|(${ANY})|rows?|records?|results?|credits?|items?|people|companies|usd|eur)?$`, "i");

function asNumber(v: unknown): { value: number; unit?: Unit } | null {
  if (typeof v === "number") return Number.isFinite(v) ? { value: v } : null;
  if (typeof v !== "string") return null;
  const m = NUMBER.exec(v.trim());
  // Ten digits and more are an id or a moment, never a limit.
  if (!m || m[1]!.replace(/\D/g, "").length >= 10) return null;
  const unit = unitOf(m[3]);
  return { value: Number(m[1]!.replaceAll(",", "")) * (/k/i.test(m[2] ?? "") ? 1000 : 1), ...(unit ? { unit } : {}) };
}
/** The number words alone, and "none" or "unlimited", which stand where a limit does. */
const WORD = /^(?:an?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|hundred|thousand|dozen|none|no limit|unlimited|all)$/i;
/** Up to a few words around digits: "at most 3", "3 per company", "50-200", "10+". */
const AROUND = /^(?:\p{L}+\.?\s+){0,3}[^\p{L}\p{N}{}]*\p{N}[^\p{L}{}]*(?:[\p{L}/%]+\.?\s*){0,4}[^\p{L}\p{N}{}]*$/u;
const DATE = /^\d{4}-\d{2}(?:-\d{2})?(?:[T ].*)?$|^\d{1,2}:\d{2}(?::\d{2})?$/;
/** A text that isn't read as a number and could be one, for a person to look at. Null for any other text, and for what is taken from somewhere else. */
function couldBe(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const said = oneLine(v).trim();
  const s = said.replace(/^\{\{([^{}A-Za-z]*)\}\}$/, "$1").trim();
  if (!s || s.length > 60 || DATE.test(s) || !(WORD.test(s) || AROUND.test(s) || Number.isFinite(Number(s)))) return null;
  // Many digits can be a phone number or an account: said without them.
  const digits = s.replace(/\P{N}/gu, "").length;
  return digits >= 10 ? `a value of ${digits} digits` : `"${said.replaceAll('"', "'")}"`;
}
function parsed(v: unknown): unknown {
  if (typeof v !== "string" || !/^\s*[[{]/.test(v)) return undefined;
  try {
    return JSON.parse(v);
  } catch {
    return undefined;
  }
}

/** Every fixed number of a step's settings, by the setting it stands in. */
export function readings(node: unknown): Reading[] {
  const out: Reading[] = [];
  const walk = (at: unknown, of: string, unit: Unit | undefined) => {
    const inner = parsed(at);
    if (inner !== undefined) return walk(inner, of, unit);
    if (Array.isArray(at)) return at.forEach((x) => walk(x, of, unit));
    if (isRecord(at)) {
      // A rule names what it reads beside the value it compares that with.
      const reads = Array.isArray(at.dataPath) ? keyWords(at.dataPath.join(" ")) : "";
      for (const [key, x] of Object.entries(at)) {
        if (NO_SETTING.has(key)) continue;
        const words = keyWords(key.split("|").at(-1)!);
        const next = HOLDER.test(key) ? reads || of : words;
        if (isId(next)) continue;
        const beside = at[`${key}Unit`] ?? at[`${key}_unit`] ?? at.unit;
        walk(x, next, unitOf(typeof beside === "string" ? beside : undefined) ?? unitOf(words.split(" ").at(-1)) ?? (HOLDER.test(key) ? unit : undefined));
      }
      return;
    }
    const n = asNumber(at);
    const raw = n || TEXT.test(of) ? null : couldBe(at);
    if (n) out.push({ of, ...n, ...(n.unit ?? unit ? { unit: n.unit ?? unit } : {}) });
    else if (raw) out.push({ of, value: null, raw });
  };
  walk(node, "", undefined);
  return out;
}

const NAMED: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, fifty: 50, hundred: 100 };
const BOUNDS = /\b(?:most|max\w*|min\w*|least|limit\w*|cap\w*|up to|only|no more than|just|than|top)\W*(?:of\W*)?$/i;
/** The numbers a sentence names, each time it does. Dates, clock times and what is part of an id aren't any. */
export function saidNumbers(sentence: string): Said[] {
  const text = oneLine(sentence).replace(/\b\d{4}-\d{2}-\d{2}\S*|\b\d{1,2}:\d{2}\b|\bhttps?:\S+|\b[0-9a-f]{8}-[0-9a-f-]{27}\b/gi, " ");
  const out: Said[] = [];
  for (const m of text.matchAll(new RegExp(`(?<![A-Za-z_.\\d])(\\d[\\d,]*(?:\\.\\d+)?)(?:\\s?(k|m)\\b)?\\s?(%)?(?:[\\s-]?(${ANY})\\b)?(?![A-Za-z_\\d])`, "gi"))) {
    const unit = unitOf(m[4]);
    out.push({ value: Number(m[1]!.replace(/,$/, "").replaceAll(",", "")) * ({ k: 1000, m: 1_000_000 }[m[2]?.toLowerCase() ?? ""] ?? 1), ...(unit ? { unit } : {}), ...(m[3] ? { percent: true as const } : {}) });
  }
  const waits = /\b(?:waits?|pauses?|delays?|holds?)\b/i.test(text);
  for (const m of text.matchAll(new RegExp(`(?<![\\w-])(an?|${Object.keys(NAMED).join("|")})(?:[\\s-](${ANY})(?:'s)?)?\\b`, "gi"))) {
    const unit = unitOf(m[2]);
    const value = NAMED[m[1]!.toLowerCase()] ?? (unit ? 1 : null);
    // "one row for each buyer" is no limit, and "at most one" is.
    const loose = /^a/i.test(m[1]!) ? !waits : value === 1 && !unit && !BOUNDS.test(text.slice(0, m.index));
    if (value !== null) out.push({ value, ...(unit ? { unit } : {}), ...(loose ? { loose: true as const } : {}) });
  }
  return out;
}

const equal = (a: number, b: number) => Math.abs(a - b) < 1e-9 * Math.max(1, Math.abs(a));
/** Equal in value and in unit. With a unit on one side only, nothing says that they are. */
const same = (s: Said, r: Reading) => r.value !== null && (s.unit && r.unit ? equal(s.value * SECONDS[s.unit], r.value * SECONDS[r.unit]) : !s.unit === !r.unit && (equal(s.value, r.value) || (!!s.percent && equal(s.value / 100, r.value))));
export const wordOf = (x: Reading | Said): string => "raw" in x ? `${x.of ? `${x.of} ` : ""}${x.raw}` : `${"of" in x && x.of ? `${x.of} ` : ""}${x.value!.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 6 })}${"percent" in x && x.percent ? "%" : ""}${x.unit && !("of" in x && new RegExp(`\\b${x.unit}s?$`).test(x.of)) ? ` ${x.unit}${x.value === 1 ? "" : "s"}` : ""}`;

export interface Numbers {
  /** Every fixed number of the draft's step. */
  built: Reading[];
  /** In the plan's sentence, and no setting of the step holds it. */
  missing: Said[];
  /** Those of `built` that the plan's sentence doesn't name. */
  more: Reading[];
  /** Each value is on both sides, and nothing says which of the plan's numbers each setting is. */
  unsure: boolean;
  /** The numbers the sentence names. */
  said: Said[];
}

/** A number that golive.md, which Gate A approved, changes at go-live: `from` in the draft, `to` once live. */
export interface Edited { of: string; from: number; to: number }
/** The setting a path in a step ends in, as `readings` names it. */
export const settingOf = (path: readonly string[]): string => keyWords([...path].reverse().find((x) => !HOLDER.test(x))?.split("|").at(-1) ?? "");

/** `edits`: what the person approved to be another number in the draft than once live. */
export function compareNumbers(said: readonly Said[], built: readonly Reading[], edits: readonly Edited[] = []): Numbers {
  const once = <T extends Reading | Said>(xs: readonly T[]) => [...new Map(xs.map((x) => [wordOf(x), x])).values()];
  const tied = edits.filter((e) => built.some((r) => r.of === e.of && r.value !== null && equal(r.value, e.from)));
  const now = once(built.filter((r) => !tied.some((e) => r.of === e.of && r.value !== null && equal(r.value, e.from))));
  const all = once(said).filter((s) => !s.loose || now.some((r) => r.value === s.value));
  const open = all.filter((s) => !tied.some((e) => !s.unit && (equal(s.value, e.from) || equal(s.value, e.to))));
  const missing = open.filter((s) => !s.loose && !now.some((r) => same(s, r)));
  const more = now.filter((r) => !open.some((s) => same(s, r)));
  const one = all.length === 1 && now.length === 1;
  // What golive.md sets is tied to its setting; what is left over is one number against one, or not told.
  return { built: now, missing, more, unsure: !missing.length && !more.length && now.length > 0 && !one, said: all };
}
