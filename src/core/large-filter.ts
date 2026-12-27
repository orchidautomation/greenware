/**
 * What stands in for a saved audience's filter that is too large to copy (ORCHID-746). Some lists are thousands of "record
 * is this or that", or compare a field with whole texts: one filter of 4 MB, several times in a map, is a map no agent can
 * read, and Clay's CLI can't be asked by it either. The audience's id says the same. workspace.json has the filter itself.
 */

/** Longer than this as text, a filter is stood in for. */
export const LARGE_FILTER = 4_000;

export interface SavedFilter {
  type: "SavedFilter";
  /** The saved audience that has this filter. */
  audience: string;
  /** What tells it from another filter, like the key of a small one. */
  hash: string;
  size: number;
  conditions: number;
  /** Who it holds, in words short enough to read. */
  says: string;
  /** What reading the whole filter said, once. */
  reading: { role: string | null; basis: string | null; extras: string[] };
  uses: Record<string, string>;
  /** Whether it holds only people who asked not to be contacted, and whether something in it sounds like it. */
  sure: boolean;
  sounds: boolean;
  moving: boolean;
}

export const isSaved = (x: unknown): x is SavedFilter => typeof x === "object" && x !== null && (x as { type?: unknown }).type === "SavedFilter" && typeof (x as { hash?: unknown }).hash === "string";

/** The stand-in as somebody writes it: Research's target for a play that uses that audience as it is. */
export const namedBy = (x: SavedFilter): string => JSON.stringify({ type: x.type, audience: x.audience, hash: x.hash });
/** Every stand-in in a filter, however deep. */
export const savedIn = (x: unknown): SavedFilter[] => {
  if (isSaved(x)) return [x];
  if (typeof x !== "object" || x === null) return [];
  const { items, condition } = x as { items?: unknown; condition?: unknown };
  return [items, condition].flat().flatMap(savedIn);
};

/** The same filter with only what tells each stand-in apart: its words change when a field is renamed. */
export const bareSaved = (x: unknown): unknown => {
  if (isSaved(x)) return { type: x.type, hash: x.hash };
  if (typeof x !== "object" || x === null || !savedIn(x).length) return x;
  const { items, ...rest } = x as { items?: unknown };
  return { ...rest, ...(Array.isArray(items) ? { items: items.map(bareSaved) } : {}) };
};
