import { marker } from "./private-data.ts";

/**
 * Two code steps of a workflow hold the client's whole rep list: names, work addresses and CRM owner IDs (ORCHID-772).
 * What gw writes about a draft leaves their code out. Nothing is lost: Greenware writes that code from the list, which
 * stays on this computer, and Build copies it into the steps again.
 *
 * The names are the ones core/reps.ts exports as WHO_NODE and FIND_NODE. test/rep-code.test.ts compares them.
 */
export const REP_STEPS = ["[GREENWARE] who gets this", "[GREENWARE] who to look up"] as const;
/** The first line of that code, whatever the step is called. */
const HEAD = `# ${REP_STEPS[0]}`;

/** Stands where the code was. It is a marker, so gw refuses to write it into Clay. */
export const REP_CODE_LEFT_OUT = marker("code left out: it holds the client's rep list, and Greenware writes this step again from that list");

const isRepStep = (name: unknown) => typeof name === "string" && REP_STEPS.some((x) => name === x || name.startsWith(`${x}: `));

/** A node as Clay has it, without the code of a step that holds the rep list. The same object when it isn't one. */
export function withoutRepCode<T extends Record<string, unknown>>(node: T): T {
  const named = isRepStep(node.name);
  const clean = (value: unknown, key?: string): unknown => {
    if ((named && key === "code") || (typeof value === "string" && value.includes(HEAD))) return REP_CODE_LEFT_OUT;
    if (Array.isArray(value)) return value.map((v) => clean(v));
    return value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clean(v, k)])) : value;
  };
  return named || JSON.stringify(node).includes(HEAD) ? (clean(node) as T) : node;
}
