/**
 * The board draws a list item again when it is a new object, and every read makes new objects. These keep the old one
 * where nothing in it changed, so a read that found nothing new draws nothing (ORCHID-742).
 */

/** `next`, with each item equal to one in `prev` replaced by that one; `prev` itself when all of them are, in order. */
export function keepItems<T>(prev: T[] | undefined, next: T[]): T[] {
  if (!prev?.length) return next;
  const had = new Map<string, T[]>();
  for (const x of prev) {
    const key = JSON.stringify(x);
    const same = had.get(key);
    if (same) same.push(x);
    else had.set(key, [x]);
  }
  const kept = next.map((x) => had.get(JSON.stringify(x))?.shift() ?? x);
  return kept.length === prev.length && kept.every((x, i) => x === prev[i]) ? prev : kept;
}

/** The same for the board's model: its rows one by one, and the old model when nothing in it changed. */
export function keepModel<M extends { rows: unknown[] }>(prev: M, next: M): M {
  const rows = keepItems(prev.rows, next.rows);
  const kept = { ...next, rows };
  return rows === prev.rows && JSON.stringify({ ...prev, rows: [] }) === JSON.stringify({ ...kept, rows: [] }) ? prev : kept;
}
