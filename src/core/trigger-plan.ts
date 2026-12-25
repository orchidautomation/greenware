/**
 * Which Clay trigger types can hold a test dataset. `clay workflows test-data list --trigger <id>` refuses the
 * others with a validation error (live Clay, 2026-12-05): a scheduled trigger, a Clay table invocation, a lead
 * form, a Reps sequence and a manual audience hold no test dataset, so Verify must not ask them for one.
 *
 * Clay's refusal names the types it does serve:
 * "Test data is available on audience_segment, audience_scheduled, csv_upload, manual, action_source_scheduled,
 * webhook, audience_signal triggers."
 *
 * The twin replays the same rule (`src/clay/twin.ts`, `DATASET_TRIGGERS`). This is the engine's single list: the
 * clay lane should import it there and from `src/clay/triggers.ts`, so the twin and the engine can't drift
 * (ORCHID-410). A test asserts the two lists agree while the twin keeps its own copy.
 */

import { TRIGGER_TYPES } from "../clay/triggers.ts";

export const TEST_DATASET_TRIGGERS = [
  "audience_segment",
  "audience_scheduled",
  "audience_signal",
  "csv_upload",
  "manual",
  "webhook",
  "action_source_scheduled",
] as const;

export type TestDatasetTrigger = (typeof TEST_DATASET_TRIGGERS)[number];

/**
 * The trigger types Clay has no test dataset for (its refusal's complement). A type outside both lists is
 * unknown to the engine: Verify reads it rather than dropping its rows silently.
 */
export const NO_TEST_DATASET_TRIGGERS = ["scheduled", "clay_table", "ad_lead_form", "reps_sequence", "audience_manual"] as const;

export function holdsTestDataset(triggerType: string): boolean {
  return (TEST_DATASET_TRIGGERS as readonly string[]).includes(triggerType);
}

export function lacksTestDataset(triggerType: string): boolean {
  return (NO_TEST_DATASET_TRIGGERS as readonly string[]).includes(triggerType);
}

/**
 * The role need a plan declares in `prereqs.json` `triggers[]`, and the one Clay trigger type each produces
 * (`knowledge/synthesis/01-clay-workflows-mechanics.md` §3.1-3.2, `WF/trigger-selection.md`): the trigger follows
 * from what a source audience means, not from a keyword in its name (ORCHID-422).
 */
export const TRIGGER_NEEDS = [
  "on-membership",
  "sweep",
  "signal-event",
  "incoming-webhook",
  "file-upload",
  "manual-run",
  "search-sweep",
  "timer",
  "table-invoke",
  "lead-form",
  "rep-add",
  "manual-audience",
] as const;

export type TriggerNeed = (typeof TRIGGER_NEEDS)[number];

export interface TriggerRule {
  type: (typeof TRIGGER_TYPES)[number];
  /** Whether Clay gives the type a test dataset (`test-data list --trigger`). */
  dataset: boolean;
  /** How one run of this trigger is counted, the unit the cost estimate prices. */
  cost: string;
}

/** need -> the trigger type it produces, whether that type holds a test dataset, and its cost shape. */
export const TRIGGER_BY_NEED: Record<TriggerNeed, TriggerRule> = {
  "on-membership": { type: "audience_segment", dataset: true, cost: "one run per member entering the segment" },
  sweep: { type: "audience_scheduled", dataset: true, cost: "one run per member per scheduled pass" },
  "signal-event": { type: "audience_signal", dataset: true, cost: "one run per signal event and record" },
  "incoming-webhook": { type: "webhook", dataset: true, cost: "one run per POST" },
  "file-upload": { type: "csv_upload", dataset: true, cost: "one run per CSV row" },
  "manual-run": { type: "manual", dataset: true, cost: "one run per manual invocation" },
  "search-sweep": { type: "action_source_scheduled", dataset: true, cost: "one run per search hit" },
  timer: { type: "scheduled", dataset: false, cost: "one run per tick, with no entity context" },
  "table-invoke": { type: "clay_table", dataset: false, cost: "one run per row the table invokes" },
  "lead-form": { type: "ad_lead_form", dataset: false, cost: "one run per form submission" },
  "rep-add": { type: "reps_sequence", dataset: false, cost: "one run per record a rep adds" },
  "manual-audience": { type: "audience_manual", dataset: false, cost: "one run per manual audience run" },
};

/** An assertion whose tool tests a node or code directly with inputs, so it needs no test row to pass. */
export const NODE_TEST_TOOL = /\b(?:nodes|code) test\b/;
/** A read of the draft's own structure or settings: the deterministic graph check. */
const GRAPH_CHECK_TOOL = /\bworkflows (?:graph|nodes) get\b/;
/** A tool that also names a run is proven by rows, whatever else it names. */
const ROW_RUN_TOOL = /\btest-data run\b|\bworkflows runs\b/;

export type RowlessCheck = "node-test" | "code-test" | "graph";

/**
 * How an assertion can be proven without a test row, or null when only rows prove it. A node test and a code test
 * carry their own inputs; a graph check reads the draft, so it proves only a `deterministic` assertion, never a
 * holdout score or a judgment.
 */
export function rowlessCheck(assertion: { tool: string; kind?: string }): RowlessCheck | null {
  if (ROW_RUN_TOOL.test(assertion.tool)) return null;
  const test = NODE_TEST_TOOL.exec(assertion.tool)?.[0];
  if (test) return test === "code test" ? "code-test" : "node-test";
  return assertion.kind === "deterministic" && GRAPH_CHECK_TOOL.test(assertion.tool) ? "graph" : null;
}

/** Who is included or left out, and where something is written: only a record that went there shows it. */
const NEEDS_RECORD: readonly [RegExp, string][] = [
  [/\b(?:includ|exclud|exclusion|suppress|omit|qualif|eligib)\w*|\b(?:left|leaves?|kept|keeps?) out\b|\bselects?\b|\bonly\b[^.;]*\b(?:continues?|enters?|reach(?:es)?|pass(?:es)?|go(?:es)? on)\b/i, "who is included or left out"],
  [/\b(?:writ(?:es?|ten|ing)|sav(?:es?|ed)|creat(?:es?|ed)|updat(?:es?|ed)|upserts?|upserted|posts?|posted|sends?|sent|stamp(?:s|ed)?)\b|\b(?:routed|assigned|goes|go|delivered) to\b/i, "where something is written or sent"],
];

/**
 * Why a test of a step alone can't confirm an assertion in a play that has real rows, or null when it can (ORCHID-782). It
 * counts, as its own result and never as a pass on real records, for a `deterministic` claim about how a code or
 * conditional step decides.
 */
export function stepTestRefusal(assertion: { statement: string; kind?: string; tool: string }, nodeTypes: readonly (string | undefined)[]): string | null {
  if (rowlessCheck(assertion) !== "node-test") return "its contract tool isn't `workflows nodes test`";
  if (assertion.kind !== "deterministic") return `it is a ${assertion.kind ?? "judgment"} check, not a deterministic one`;
  if (!nodeTypes.length || nodeTypes.some((t) => t !== "code" && t !== "conditional")) return "its pathNode isn't a code or conditional step";
  const about = NEEDS_RECORD.find(([words]) => words.test(assertion.statement))?.[1];
  return about ? `it says ${about}, which only a real record shows` : null;
}

/**
 * The trigger types whose test rows Clay does not take from a real source on their own: no dataset at all, or one that
 * holds typed or generated rows until a real payload or run exists. Only a play built from these may prove an
 * assertion without rows, and only when no declared trigger claims a real origin.
 */
export const ROWLESS_TRIGGERS: readonly string[] = ["webhook", "manual", ...NO_TEST_DATASET_TRIGGERS];

/** The segment entry points Verify can load record samples on. */
export const SEGMENT_ENTRY_POINTS: readonly string[] = ["audience_segment", "audience_scheduled"];

const quote = (values: readonly string[]) => values.map((v) => `"${v}"`).join(", ");

/**
 * Plan-side trigger rules (ORCHID-422):
 * - a declared `need` must produce the `type` the table gives it;
 * - a plan whose declared triggers all lack a test dataset is refused, naming both remedies, unless every assertion is
 *   proven without rows ({@link rowlessCheck}, ORCHID-604);
 * - `audience_manual` is refused unless a segment entry point exists (other dataset triggers bring their own rows);
 * - a no-Audiences plan whose data arrives by CSV or webhook keeps ORCHID-252's accepted path: not refused here.
 */
export function triggerPlanErrors(
  triggers: ReadonlyArray<{ need: TriggerNeed; type: string }>,
  opts: { dataPlan: boolean; sourceOrigins: readonly string[]; assertions?: ReadonlyArray<{ tool: string; kind?: string }> },
): string[] {
  const errors: string[] = [];
  for (const [i, t] of triggers.entries()) {
    const rule = TRIGGER_BY_NEED[t.need];
    if (t.type !== rule.type) {
      errors.push(
        `prereqs.json: trigger ${i + 1} pairs need "${t.need}" with "${t.type}", but the table gives ${rule.type} ` +
          `(${rule.dataset ? "holds a test dataset" : "holds no test dataset"}; ${rule.cost}). Use "${rule.type}", or change the need`,
      );
    }
  }
  const types = triggers.map((t) => t.type);
  const segmentEntry = types.some((t) => SEGMENT_ENTRY_POINTS.includes(t));
  if (types.includes("audience_manual") && !segmentEntry) {
    errors.push(
      `prereqs.json: trigger ${types.indexOf("audience_manual") + 1} is audience_manual, which holds no test dataset, and no segment entry point is declared. ` +
        `A webhook, manual or CSV trigger brings its own records, so the manual audience itself is never exercised in a test; ` +
        `add an audience_segment or audience_scheduled trigger (need "on-membership" or "sweep") on that audience`,
    );
  }
  if (!triggers.length || types.some(holdsTestDataset)) return errors;
  if (opts.dataPlan && opts.sourceOrigins.some((o) => o === "csv" || o === "webhook")) return errors;
  // Nothing to load is fine when nothing needs loading: every assertion is proven by a node test, code test or graph check.
  if (opts.assertions?.length && opts.assertions.every((a) => rowlessCheck(a))) return errors;
  errors.push(
    `plan.md: none of this plan's triggers (${types.join(", ")}) can hold a test dataset, so Verify has no rows to test and would stop before its agent runs. ` +
      `Two ways out: add a segment entry point (need "on-membership" -> audience_segment, or "sweep" -> audience_scheduled; ${SEGMENT_ENTRY_POINTS.join(" or ")} take record samples), ` +
      `or make the assertions node tests (tool "gw clay workflows nodes test <wf> <node> --inputs <file>"), every one of them a ` +
      `node test, a code test or, if deterministic, a graph check (tool "gw clay workflows graph get <wf> --mode full"). A trigger that holds a dataset is one of ${quote(TEST_DATASET_TRIGGERS)}`,
  );
  return errors;
}
