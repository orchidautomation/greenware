/** Saved audience filter ASTs: comparing a saved one with a reviewed one, and showing a person what differs. */
import { canonical } from "./integrity.ts";

const RELATIVE_DATE = new Set(["WithinLast", "NotWithinLast", "WithinNext", "NotWithinNext"]);

/**
 * One spelling for a relative-date window: a numeric value, a singular time unit, and weeks as days (a rolling week
 * is exactly seven days). Months keep their unit, since their length varies.
 */
export function normalizeRelativeDates(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(normalizeRelativeDates);
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = Object.fromEntries(Object.entries(node).map(([k, v]) => [k, normalizeRelativeDates(v)]));
  if (typeof out.operator !== "string" || !RELATIVE_DATE.has(out.operator)) return out;
  const value = typeof out.value === "string" && /^\d+$/.test(out.value) ? Number(out.value) : out.value;
  const unit = typeof out.timeUnit === "string" ? out.timeUnit.replace(/s$/, "") : out.timeUnit;
  if (unit === "week" && typeof value === "number") return { ...out, value: value * 7, timeUnit: "day" };
  return { ...out, value, timeUnit: unit };
}

/** Whether two filters describe the same cut: equal, up to how a relative-date window is spelled. */
export function sameFilter(a: unknown, b: unknown): boolean {
  return canonical(normalizeRelativeDates(a) ?? null) === canonical(normalizeRelativeDates(b) ?? null);
}

const word = (v: unknown) => (typeof v === "string" && /^[\w.-]+$/.test(v) ? v : JSON.stringify(v));

/** The filter as one line per condition, indented by group. Every property is shown, so no change can hide. */
export function filterLines(node: unknown, depth = 0): string[] {
  const pad = "  ".repeat(depth);
  if (!node || typeof node !== "object" || Array.isArray(node)) return [pad + JSON.stringify(node)];
  const { type, combinationMode, items, condition, dataPath, key, operator, value, timeUnit, id: _ui, ...rest } = node as Record<string, unknown>;
  const path = Array.isArray(dataPath) ? dataPath.map(word).join(".") : undefined;
  const parts = [
    // A dataPath that isn't a list is still shown, so it can't change unseen.
    path ?? (dataPath !== undefined ? `dataPath=${JSON.stringify(dataPath)}` : undefined),
    key !== undefined && !(Array.isArray(dataPath) && key === dataPath.at(-1)) ? `key=${word(key)}` : undefined,
    operator !== undefined ? word(operator) : undefined,
    value !== undefined ? JSON.stringify(value) : undefined,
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
