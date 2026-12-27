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

/** Clay's refusal of a record row on a trigger that can't hold one. */
export const RECORD_SAMPLE_REFUSAL = "Only audience triggers hold record test samples";

/**
 * A signal trigger's test dataset has no source of its own: its rows are signal events, which the
 * engine makes (made-events.ts) or a person supplies (`gw test-data <play> add --signal-event <file>`). Clay lists both
 * as `manual` (GitHub #196).
 */
export const SIGNAL_EVENT_TRIGGER = "audience_signal";

export function signalEventCommand(ref: string): string {
  return `gw test-data ${ref} add --signal-event <file>`;
}

export function holdsRecordSamples(triggerType: string): boolean {
  return RECORD_SAMPLE_TRIGGERS.includes(triggerType);
}

/** Clay trigger type names written in a text, as whole tokens (`scheduled` is not read inside `audience_scheduled`). */
export function triggerTypesIn(text: string): string[] {
  return TRIGGER_TYPES.filter((t) => new RegExp(`(?<![A-Za-z0-9_])${t}(?![A-Za-z0-9_])`).test(text));
}
