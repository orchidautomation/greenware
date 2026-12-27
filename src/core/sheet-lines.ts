import type { SheetSection } from "./client-facts.ts";
import type { SheetChange } from "./client-sheet.ts";

/** The lines a part numbers because it has several of them: `icp.check_1`, `icp.check_2`. */
const familyOf = (key: string): string | null => /^(.+)_\d+$/.exec(key)?.[1] ?? null;

type Page = ReadonlyMap<string, string>;
export const pageOf = (sections: readonly SheetSection[]): Page => new Map(sections.flatMap((s) => s.facts.map((x) => [`${s.id}.${x.key}`, x.says] as const)));

/**
 * Of what a yes with corrections changed, the lines the corrections moved: no line that reads the same after a yes
 * without them (`plain`, null when that isn't known), and none that only got another number, because one before it came
 * or went. What is left of those says what came and what went.
 */
export function movedBy(changed: readonly SheetChange[], before: Page, after: Page, plain: Page | null): SheetChange[] {
  const texts = (page: Page, family: string) => new Set([...page].flatMap(([key, says]) => (familyOf(key) === family ? [says] : [])));
  return changed.flatMap((c) => {
    const family = familyOf(c.key);
    if (!family) return plain && (plain.get(c.key) ?? null) === c.after ? [] : [c];
    const [was, is, without] = [texts(before, family), texts(after, family), plain && texts(plain, family)];
    const went = c.before !== null && !is.has(c.before) && (!without || without.has(c.before)) ? c.before : null;
    const came = c.after !== null && !was.has(c.after) && !without?.has(c.after) ? c.after : null;
    return went === null && came === null ? [] : [{ key: c.key, before: went, after: came }];
  });
}
