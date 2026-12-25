import { z } from "zod";
import { plannerText } from "./gate-decisions.ts";
import { rawPrereqs } from "./open-settings.ts";

/**
 * What the plan itself says could leave the person with nothing (ORCHID-739): `risks` in prereqs.json. A plan said in its
 * risk table that Build would stop if the first lookup failed; Gate A didn't show it, and Build stopped there. Read as
 * data and never looked for in the plan's prose.
 */
export const RISK_EFFECTS = {
  build_stops: "Build may stop",
  nothing_sent: "Nothing may be sent",
  nothing_found: "Nothing may be found",
} as const;

const Risk = z.object({
  effect: z.enum(Object.keys(RISK_EFFECTS) as [keyof typeof RISK_EFFECTS], { error: () => `must be one of ${Object.keys(RISK_EFFECTS).join(", ")}` }),
  what: z.string().trim().min(1),
  youCan: z.string().trim().min(1),
});

const EXAMPLE = '{"effect":"build_stops","what":"The first lookup may fail in this workspace. Build tests Find won deals first and stops if it fails","youCan":"Open Find won deals in Clay and run it once before you approve"}';

const entries = (dir: string): unknown[] => {
  const raw = (rawPrereqs(dir) as { risks?: unknown } | null)?.risks;
  return raw === undefined || raw === null ? [] : Array.isArray(raw) ? raw : [raw];
};

const stop = (s: string) => s.replace(/[.\s]+$/, "");

/** Each risk on one line, in the planner's words. One that can't be read is still named. */
export const planRisks = (dir: string): string[] =>
  entries(dir).map((x, i) => {
    const r = Risk.safeParse(x);
    return r.success ? `${RISK_EFFECTS[r.data.effect]}: ${stop(plannerText(r.data.what))}. What you can do: ${stop(plannerText(r.data.youCan))}` : `The plan names a risk that can't be read (prereqs.json risks[${i}])`;
  });

/** What a new plan must get right about its risks. */
export const riskErrors = (dir: string): string[] =>
  entries(dir).flatMap((x, i) => {
    const r = Risk.safeParse(x);
    return r.success ? [] : [`prereqs.json: risks[${i}]: ${r.error.issues.map((e) => `${e.path.join(".") || "entry"}: ${e.message}`).join("; ")}. Example: ${EXAMPLE}`];
  });
