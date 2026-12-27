/**
 * A review counts as shown only once it was printed in full (ORCHID-766). Reading a gate keeps nothing: whoever prints
 * the review says so after its last line. A gw killed in between costs one more look, never a yes to something unseen.
 * A refusal can be a review too: it carries what to keep, and the command that prints it says when it did.
 */
let holding: (() => void)[] | null = null;
const carried = new WeakMap<object, (() => void)[]>();

/** Keep `record` for when the refusal being written is printed. One that nothing prints is never kept. */
export function onceRefused(record: () => void): void {
  holding?.push(record);
}

/** Run `step`; a refusal it throws carries every review that went into it. */
export function carryingReviews<T>(step: () => T): T {
  const outer = holding;
  const mine: (() => void)[] = [];
  holding = mine;
  try {
    return step();
  } catch (e) {
    if (typeof e === "object" && e !== null) carried.set(e, mine);
    throw e;
  } finally {
    holding = outer;
  }
}

/** The whole message of this refusal has been printed. A record that can't be written costs another look and nothing else. */
export function refusalPrinted(e: unknown): void {
  if (typeof e !== "object" || e === null) return;
  const records = carried.get(e) ?? [];
  carried.delete(e);
  for (const record of records) kept(record);
}

/** Write one, or leave it: an approval then asks for the review again. */
export function kept(record: () => void): void {
  try {
    record();
  } catch {
    // Not recorded, so not shown as far as any approval goes.
  }
}
