/**
 * Clay's workflow trigger types (`clay workflows triggers create --help`; `knowledge/synthesis/01-clay-workflows-mechanics.md` §3.1)
 * and the one rule about which of them take record test samples. The twin replays the rule and Plan validation
 * reads it, so both agree with Clay (GitHub #161).
 */

export const TRIGGER_TYPES = [
  "manual",
  "webhook",
  "csv_upload",
  "scheduled",
  "audience_segment",
  "audience_scheduled",
  "audience_signal",
  "audience_manual",
  "action_source_scheduled",
  "reps_sequence",
  "clay_table",
  "ad_lead_form",
] as const;

/**
 * The trigger types whose test dataset takes record rows (`test-data add --rows '[{"recordId":…}]'`): the segment
 * triggers. Clay refuses a record row on any other trigger, `audience_signal` included, with {@link RECORD_SAMPLE_REFUSAL}.
 */
export const RECORD_SAMPLE_TRIGGERS: readonly string[] = ["audience_segment", "audience_scheduled"];

/**
 * The trigger types that hold a test dataset at all (`clay workflows test-data --help`): the twin replays this rule.
 * A `scheduled`, `clay_table`, `reps_sequence`, `ad_lead_form` or `audience_manual` trigger takes no test rows, so no
 * declared origin on one can ever produce the real rows a passing verdict needs.
 */
export const DATASET_TRIGGER_TYPES: readonly string[] = ["audience_segment", "audience_scheduled", "audience_signal", "csv_upload", "manual", "webhook", "action_source_scheduled"];

/** Clay's refusal of a record row on a trigger that can't hold one. */
export const RECORD_SAMPLE_REFUSAL = "Only audience triggers hold record test samples";

export function holdsRecordSamples(triggerType: string): boolean {
  return RECORD_SAMPLE_TRIGGERS.includes(triggerType);
}

/** Clay trigger type names written in a text, as whole tokens (`scheduled` is not read inside `audience_scheduled`). */
export function triggerTypesIn(text: string): string[] {
  return TRIGGER_TYPES.filter((t) => new RegExp(`(?<![A-Za-z0-9_])${t}(?![A-Za-z0-9_])`).test(text));
}
