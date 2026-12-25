import type { Factory } from "./factory.ts";
import { inRunOrder, nodeReach, type OutsideStep } from "./golive.ts";
import type { PlayRef } from "./play.ts";
import { snapshotOf } from "./snapshot.ts";
import { judgedSteps } from "./test-guard.ts";

/**
 * The steps no test ever ran for real (ORCHID-752): the test guard stops before a step that can send or write outside
 * Clay, so approving Gate B is the first time it runs. Gate B names each one, and ops.md says how a person tries them on
 * a few records first. Read from the engine-signed snapshot. A step the guard read and proved stays inside Clay is left
 * out. A write to Audiences is listed when a test was refused for what it could set off, or when no run Verify cites
 * shows that it ran, and not while the draft only holds it off: that is the play's own record. The reason is the one the
 * guard gave. When the guard's record is missing or was edited, every step outside Clay is still listed.
 */
export function neverRunForReal(f: Factory, ref: PlayRef): OutsideStep[] {
  const nodes = Object.entries(snapshotOf(f, ref)?.draftNodes ?? {}).filter(([id, n]) => !id.startsWith("(") && n.nodeType !== "trigger");
  const { proven, refused } = judgedSteps(f, ref);
  const steps = nodes.map(([id, n]) => ({ id, ...n }));
  return inRunOrder(steps, steps.flatMap((n) => (n.from ?? []).map((from) => [from, n.id] as const))).flatMap((n): OutsideStep[] => {
    const reach = n.nodeType ? nodeReach(n.nodeType, n.tools) : { inside: false, why: "a step whose type Build didn't record" };
    if (proven.has(n.hash)) return [];
    const why = refused.get(n.hash) ?? (reach.inside ? undefined : reach.why);
    return why ? [{ id: n.id, name: n.name || n.id, why }] : [];
  });
}

/** ops.md's section on trying those steps by hand, or "" when every step was tested for real. `where` opens the workflow; `runs` lists its runs. */
export function firstLiveCheck(f: Factory, ref: PlayRef, where: string, runs: string): string {
  const steps = neverRunForReal(f, ref);
  if (!steps.length) return "";
  return `
## First live check

Greenware's tests never ran ${steps.length === 1 ? "this step" : `these ${steps.length} steps`} for real, because a test can't take back a message or a record outside Clay:

${steps.map((s) => `- "${s.name}": ${s.why}`).join("\n")}

A person starts the first real run, on two or three records they choose by name:

1. Pick records where a wrong message or record does no harm, such as your own company or a colleague.
2. If the trigger is live, records can arrive on their own at any time. Pause it in Clay first when you want this check to come before them.
3. Open ${where} and run it on those records only.
4. Look at what arrived outside Clay, then at the runs: \`${runs}\`. Resume the trigger when both are right.
`;
}
