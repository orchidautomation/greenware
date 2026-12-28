/** Saved audience filter ASTs: comparing a saved one with a reviewed one, and showing a person what differs. */
import { canonical } from "./integrity.ts";
import { hiddenSays } from "./kept-filter.ts";

const RELATIVE_DATE = new Set(["WithinLast", "NotWithinLast", "WithinNext", "NotWithinNext"]);

/** The moment a timestamp with its time zone names, in milliseconds; null for anything else, a day alone included. */
export function moment(text: string): number | null {
  // Digits past the milliseconds are read only when they are zeros, so two different moments never read as one.
  const m = /^(\d{4}-\d\d-\d\d)T(\d\d:\d\d(?::\d\d)?)(?:(\.\d{1,3})0*)?(Z|[+-]\d\d:\d\d)$/i.exec(text);
  if (!m) return null;
  // 2026-02-30 is no day, though some parsers read it as March.
  const day = Date.parse(`${m[1]}T00:00:00Z`);
  if (Number.isNaN(day) || new Date(day).toISOString().slice(0, 10) !== m[1]) return null;
  const at = Date.parse(`${m[1]}T${m[2]}${m[3] ?? ""}${m[4]}`);
  return Number.isNaN(at) ? null : at;
}

/**
 * One spelling for a date condition. A relative window: a numeric value, a singular time unit, and weeks as days (a
 * rolling week is exactly seven days); months keep their unit, since their length varies. After and Before a timestamp:
 * the moment, so `T00:00:00Z` is `T00:00:00.000Z`.
 */
export function normalizeDates(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(normalizeDates);
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = Object.fromEntries(Object.entries(node).map(([k, v]) => [k, normalizeDates(v)]));
  if ((out.operator === "After" || out.operator === "Before") && typeof out.value === "string") {
    const at = moment(out.value);
    return at === null ? out : { ...out, value: new Date(at).toISOString() };
  }
  if (typeof out.operator !== "string" || !RELATIVE_DATE.has(out.operator)) return out;
  const value = typeof out.value === "string" && /^\d+$/.test(out.value) ? Number(out.value) : out.value;
  const unit = typeof out.timeUnit === "string" ? out.timeUnit.replace(/s$/, "") : out.timeUnit;
  if (unit === "week" && typeof value === "number") return { ...out, value: value * 7, timeUnit: "day" };
  return { ...out, value, timeUnit: unit };
}

/** Whether two filters describe the same cut: equal, up to how a date is spelled. */
export function sameFilter(a: unknown, b: unknown): boolean {
  return canonical(normalizeDates(a) ?? null) === canonical(normalizeDates(b) ?? null);
}

const word = (v: unknown) => (typeof v === "string" && /^[\w.-]+$/.test(v) ? v : JSON.stringify(v));

/** The filter as one line per condition, indented by group. Every property is shown, so no change can hide. */
export function filterLines(node: unknown, depth = 0): string[] {
  const pad = "  ".repeat(depth);
  if (!node || typeof node !== "object" || Array.isArray(node)) return [pad + JSON.stringify(node)];
  const { type, combinationMode, items, condition, dataPath, key, operator, value, timeUnit, id: _ui, ...rest } = node as Record<string, unknown>;
  const path = Array.isArray(dataPath) ? dataPath.map(word).join(".") : undefined;
  const hidden = hiddenSays(operator, value);
  const parts = [
    // A dataPath that isn't a list is still shown, so it can't change unseen.
    path ?? (dataPath !== undefined ? `dataPath=${JSON.stringify(dataPath)}` : undefined),
    key !== undefined && !(Array.isArray(dataPath) && key === dataPath.at(-1)) ? `key=${word(key)}` : undefined,
    ...(hidden ? [hidden] : [operator !== undefined ? word(operator) : undefined, value !== undefined ? JSON.stringify(value) : undefined]),
    timeUnit !== undefined ? word(timeUnit) : undefined,
    ...Object.entries(rest).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${word(k)}=${JSON.stringify(v)}`),
  ].filter((p): p is string => p !== undefined);
  const mode = combinationMode === "And" ? "all" : combinationMode === "Or" ? "any" : word(combinationMode);
  const head = type === "GroupOp" ? `${mode} of:` : type === "BinOp" ? "" : word(type);
  const out = [pad + [head, ...parts].filter(Boolean).join(" ")];
  if (Array.isArray(items)) for (const item of items) out.push(...filterLines(item, depth + 1));
  else if (items !== undefined) out.push(`${pad}  items=${JSON.stringify(items)}`);
  if (condition !== undefined) out.push(...filterLines(condition, depth + 1));
  return out;
}

/** `- saved` and `+ reviewed` lines around the ones both filters share (a longest-common-subsequence line diff). */
export function filterDiff(saved: unknown, reviewed: unknown): string[] {
  const a = filterLines(saved);
  const b = filterLines(reviewed);
  const common = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) common[i]![j] = a[i] === b[j] ? common[i + 1]![j + 1]! + 1 : Math.max(common[i + 1]![j]!, common[i]![j + 1]!);
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      out.push(`    ${a[i]}`);
      i++;
      j++;
    } else if (i < a.length && (j >= b.length || common[i + 1]![j]! >= common[i]![j + 1]!)) out.push(`  - ${a[i++]}`);
    else out.push(`  + ${b[j++]}`);
  }
  // Two filters whose condition lines read the same still differ somewhere: show them whole rather than nothing.
  if (!out.some((l) => /^ {2}[-+] /.test(l))) return [`  - ${JSON.stringify(saved)}`, `  + ${JSON.stringify(reviewed)}`];
  return out;
}
