import { oneLine } from "./reasons.ts";

/**
 * The fixed numbers of a built step against the numbers in the plan's sentence for it (ORCHID-784): a limit, a maximum, a
 * count, a wait, a score. It goes by the value, whatever the setting is called. Numbers in an id, in code or in a text
 * don't count: those stay unread here, and the gate says so.
 *
 * Pure: a node as Clay answers it, or a sentence, in; numbers out.
 */

export interface Reading {
  /** The setting it stands in, as words: `limit`, `batch size`. */
  of: string;
  value: number;
  unit?: Unit;
}
/** `loose`: a word or a part of one that isn't a setting for sure ("one", "a 4-email campaign", "12,000 a month"), so nothing has to be built for it. */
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
const NO_SETTING = new Set(["id", "nodeId", "workflowId", "name", "nodeType", "incomingEdges", "outgoingEdges", "edges", "position", "inputSchema", "outputSchema", "code", "createdAt", "updatedAt", "nodeGroupId", "hash", "retryConfig"]);
/** Keys that say how a value is held, not what it is. */
const HOLDER = /^(?:\d+|value|values|static|candidates|items|entries|tools|rules|condition|config|nodeConfig|(?:merge)?inputMappingConfig|rulesConditionalConfig)$/i;
/** A value under such a key is somebody's or something's id. */
const ID = new RegExp(`\\b(?:ids?|keys?|uuid|version|${CLASSES.join("|")})$`);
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
        if (ID.test(next)) continue;
        const beside = at[`${key}Unit`] ?? at[`${key}_unit`] ?? at.unit;
        walk(x, next, unitOf(typeof beside === "string" ? beside : undefined) ?? unitOf(words.split(" ").at(-1)) ?? (HOLDER.test(key) ? unit : undefined));
      }
      return;
    }
    const n = asNumber(at);
    if (n) out.push({ of, ...n, ...(n.unit ?? unit ? { unit: n.unit ?? unit } : {}) });
  };
  walk(node, "", undefined);
  return out;
}

/** Every number that stands anywhere in a step's settings, its ids and texts too: what the plan names and none of them has is missing. */
export function mentions(node: unknown): number[] {
  const out = new Set<number>();
  const walk = (at: unknown) => {
    if (typeof at === "number") out.add(at);
    else if (typeof at === "string") for (const m of at.matchAll(/\d[\d,]*(?:\.\d+)?/g)) out.add(Number(m[0].replaceAll(",", "")));
    else if (Array.isArray(at)) at.forEach(walk);
    else if (isRecord(at)) for (const [key, x] of Object.entries(at)) if (!NO_SETTING.has(key) || key === "code") walk(x);
  };
  walk(node);
  return [...out].filter(Number.isFinite).slice(0, 400);
}

const NAMED: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, fifty: 50, hundred: 100 };
/** The numbers a sentence names. Dates, clock times and what is part of an id aren't any. */
export function saidNumbers(sentence: string): Said[] {
  const text = oneLine(sentence).replace(/\b\d{4}-\d{2}-\d{2}\S*|\b\d{1,2}:\d{2}\b|\bhttps?:\S+|\b[0-9a-f]{8}-[0-9a-f-]{27}\b/gi, " ");
  const out: Said[] = [];
  for (const m of text.matchAll(new RegExp(`(?<![A-Za-z_.\\d])(\\d[\\d,]*(?:\\.\\d+)?)(?:\\s?(k|m)\\b)?\\s?(%)?(?:[\\s-]?(${ANY})\\b)?(?![A-Za-z_\\d])`, "gi"))) {
    const unit = unitOf(m[4]);
    out.push({ value: Number(m[1]!.replace(/,$/, "").replaceAll(",", "")) * ({ k: 1000, m: 1_000_000 }[m[2]?.toLowerCase() ?? ""] ?? 1), ...(unit ? { unit } : {}), ...(m[3] ? { percent: true as const } : {}), ...(!unit && /^-[a-z]/i.test(text.slice(m.index + m[0].length)) ? { loose: true as const } : {}) });
  }
  const waits = /\b(?:waits?|pauses?|delays?|holds?)\b/i.test(text);
  for (const m of text.matchAll(new RegExp(`(?<![\\w-])(an?|${Object.keys(NAMED).join("|")})(?:[\\s-](${ANY})(?:'s)?)?\\b`, "gi"))) {
    const unit = unitOf(m[2]);
    const value = NAMED[m[1]!.toLowerCase()] ?? (unit ? 1 : null);
    if (value !== null) out.push({ value, ...(unit ? { unit } : {}), ...(unit && (waits || !/^a/i.test(m[1]!)) ? {} : { loose: true as const }) });
  }
  return out;
}

const equal = (a: number, b: number) => Math.abs(a - b) < 1e-9 * Math.max(1, Math.abs(a));
const same = (s: Said, r: Reading) => (s.unit && r.unit ? equal(s.value * SECONDS[s.unit], r.value * SECONDS[r.unit]) : equal(s.value, r.value) || (!!s.percent && equal(s.value / 100, r.value)));
export const wordOf = (x: Reading | Said) => `${"of" in x && x.of ? `${x.of} ` : ""}${x.value.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 6 })}${"percent" in x && x.percent ? "%" : ""}${x.unit && !("of" in x && new RegExp(`\\b${x.unit}s?$`).test(x.of)) ? ` ${x.unit}${x.value === 1 ? "" : "s"}` : ""}`;

export interface Numbers { /** Fixed in the draft, and not in the plan's sentence. */ built: Reading[]; /** In the plan's sentence, and nowhere in the draft's step. */ missing: Said[]; /** The sentence names some number. */ names: boolean }

/** `approved`: what golive.md, which Gate A approved, gives the draft and changes at go-live. */
export function compareNumbers(said: readonly Said[], built: readonly Reading[], anywhere: readonly number[], approved: readonly number[] = []): Numbers {
  const known = [...said, ...approved.map((value): Said => ({ value }))];
  const once = <T extends Reading | Said>(xs: T[]) => [...new Map(xs.map((x) => [wordOf(x), x])).values()];
  return {
    built: once(built.filter((r) => !known.some((s) => same(s, r)))),
    // The same digits in another unit aren't it.
    missing: once(said.filter((s) => !s.loose && !built.some((r) => same(s, r))
      && (built.some((r) => r.unit && s.unit && equal(r.value, s.value)) || ![...anywhere, ...approved].some((n) => equal(n, s.value) || (!!s.percent && equal(n, s.value / 100)))))),
    names: said.some((s) => !s.loose),
  };
}
