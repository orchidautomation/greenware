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
