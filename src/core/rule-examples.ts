import type { Standard } from "./standards.ts";

/**
 * One plan that passes a checkable standard and one that breaks it (ORCHID-763), written from its constraints, so a
 * person reads what the check does before approving the rule. `test/client-rules.test.ts` runs both through the real
 * check (src/core/standard-constraints.ts). A prose standard has none: only a person can judge it.
 */

type Constraints = Pick<Standard, "uses" | "requiresInput" | "precedes" | "writeSwitch">;

export const isChecked = (s: Constraints): boolean => Boolean(s.uses?.length || s.requiresInput?.length || s.precedes?.length || s.writeSwitch?.length);

/** A value the constraint accepts: its exact text, or one a simple regex spells out. Null when the regex is not that simple. */
function accepted(c: NonNullable<Standard["requiresInput"]>[number]): string | null {
  if (!c.regex) return c.matches.trim();
  const re = new RegExp(`^(?:${c.matches})$`);
  const tries = [c.matches, ...c.matches.replace(/^\^?\(?(?:\?:)?|\)?\$?$/g, "").split("|"), "A", "1", "true", "example"].map((x) => x.replace(/\\(.)/g, "$1"));
  return tries.find((x) => x.trim() && !/[`\n]/.test(x) && re.test(x)) ?? null;
}

/** The plan's steps, in order, that keep every constraint, or with `breaks` that break the first one. Null when no example can be written. */
export function exampleSteps(s: Constraints, breaks = false): string[] | null {
  const calls = new Map<string, string[]>();
  const pass = (fn: string, input?: string) => calls.set(fn, [...(calls.get(fn) ?? []), ...(input ? [`\`${input}\``] : [])]);
  let broken = !breaks;
  for (const c of s.requiresInput ?? []) {
    const value = accepted(c);
    if (value === null) return null;
    pass(c.function, `${c.input}: ${broken ? value : "something else"}`);
    broken = true;
  }
  for (const w of s.writeSwitch ?? []) {
    for (const [input, on] of Object.entries(w.writesWhen)) pass(w.function, `${input}: ${broken ? !on : on}`);
    broken = true;
  }
  const order = [...calls.keys()];
  for (const p of s.precedes ?? []) {
    if (!order.includes(p.then)) order.push(p.then);
    if (order.includes(p.first)) order.splice(order.indexOf(p.first), 1);
    if (broken) order.splice(order.indexOf(p.then), 0, p.first);
    broken = true;
  }
  for (const fn of s.uses ?? []) {
    if (order.includes(fn)) continue;
    if (broken) order.push(fn);
    broken = true;
  }
  return order.length ? order.map((name) => `call \`${name}\`${calls.get(name)?.length ? ` with ${calls.get(name)!.join(" and ")}` : ""}`) : ["write the results to Audiences"];
}

export function ruleExamples(s: Constraints): { passes: string; fails: string } | undefined {
  if (!isChecked(s)) return undefined;
  const passes = exampleSteps(s);
  const fails = exampleSteps(s, true);
  return passes && fails ? { passes: passes.join(", then "), fails: fails.join(", then ") } : undefined;
}
