import recording from "../../fixtures/twin/recorded-handoff-actions.json" with { type: "json" };

/** Clay's own Look up in Audiences, as recorded from its live schema. */
const KEY = "lookup-in-audiences";
const action = recording.actions.find((a) => a.actionKey === KEY)!;

export const AUDIENCE_LOOKUP = {
  key: KEY,
  packageId: action.packageId,
  /** The most records it returns, and what it returns without a limit. */
  max: (action.inputParameters.find((p) => p.name === "limit")!.typeSettings as { max: number }).max,
  byDefault: (action.inputParameters.find((p) => p.name === "limit")!.typeSettings as { defaultValue: number }).defaultValue,
  /** The date of a real run that showed what it returns, or null while nobody has seen one: `readings` in the recording, the one place that says so. */
  answerSeen: recording.readings[KEY].answerSeen as string | null,
} as const;
