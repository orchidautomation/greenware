/**
 * Accepting an answer that has only one meaning (ORCHID-733). A stage's file is judged on what it says, not on how it
 * spells it: a number where text belongs, digits where a number belongs, or one item where a list belongs has a single
 * reading, so the engine reads it instead of failing the stage. Anything with two readings is returned untouched, and
 * the check that follows refuses it.
 *
 * Never use these for an id, an approval, a limit, or a value that decides what is spent or written: those must be
 * written exactly.
 */

/** Text that says there is nothing: never one item of a list. */
const NOTHING = /^\W*(?:none|n\/?a|nothing|null)?\W*$/i;

/** A number where text belongs (`"expectedCount": 40`) is that number written out. */
export function asText(value: unknown): unknown {
  return typeof value === "number" && Number.isFinite(value) ? String(value) : value;
}

/** Plain digits in quotes (`"3"`) are that number. `"1,234"`, `"~40"` and `"3 rows"` have other readings and stay text. */
export function asNumber(value: unknown): unknown {
  return typeof value === "string" && /^\s*\d{1,15}(?:\.\d+)?\s*$/.test(value) ? Number(value) : value;
}

/** One item where a list belongs is a list of that item. Null, empty text and "none" are not an item. */
export function asList(value: unknown): unknown {
  if (Array.isArray(value) || value === undefined || value === null) return value;
  if (typeof value === "string" && NOTHING.test(value)) return value;
  return [value];
}

/** True for text that gives nothing: blank, or a template's `<why>` left as it was. */
export function saysNothing(text: string | undefined | null): boolean {
  return !text?.trim() || /^<[^<>]*>$/.test(text.trim());
}

/** A name as a person reads it: case, spacing, markdown, quotes and the ways to type ≥, ≤, → and a dash don't change it. */
export function foldName(name: string): string {
  return name
    .normalize("NFKC")
    .replace(/[`"“”]|\*\*/g, "")
    .replace(/[‘’]/g, "'")
    .replace(/≥/g, ">=")
    .replace(/≤/g, "<=")
    .replace(/\s*(?:→|-->|──>|──▶|➔|⟶)\s*/g, "->")
    .replace(/[‐-―−]/g, "-")
    .replace(/\s*(->|>=|<=)\s*/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.$/, "")
    .toLowerCase();
}

/** The areas an audit finding is filed under. A label for the reader: nothing decides on it (`severity` does). */
export const AUDIT_AREAS = ["credits", "simplify", "prompts", "style", "safety", "reliability", "other"] as const;

/** A finding under an area of its own ("latency") is filed under "other", its word kept at the start of the text. */
export function auditFinding(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  const { area, finding } = value as { area?: unknown; finding?: unknown };
  if (typeof area !== "string" || !area.trim() || typeof finding !== "string") return value;
  const word = area.trim();
  if ((AUDIT_AREAS as readonly string[]).includes(word.toLowerCase())) return { ...value, area: word.toLowerCase() };
  return { ...value, area: "other", finding: `${word}: ${finding}` };
}
