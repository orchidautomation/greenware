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
  /** The input that names the fields to look records up by. A field's own input, `fields|<id>`, is there only once it is named here. */
  by: "fields|fieldsToFilterBy",
} as const;

/** Why the inputs of a lookup don't say which fields it looks records up by, or null: the fields are named in `by`, and each has its value in `fields|<id>`. */
export function lookupByIssue(named: unknown, inputs: readonly string[]): string | null {
  const { key, by } = AUDIENCE_LOOKUP;
  if (!Array.isArray(named) || !named.length) return `${key} needs ${by}, the list of field ids to look records up by, such as ["email"]`;
  const given = inputs.filter((k) => k.startsWith("fields|") && k !== by).map((k) => k.slice("fields|".length));
  const unlisted = given.filter((id) => !named.includes(id));
  if (unlisted.length) return `${key} has fields|${unlisted[0]}, and ${by} doesn't list ${unlisted[0]}`;
  const missing = named.filter((id) => !given.includes(String(id)));
  return missing.length ? `${key} lists ${String(missing[0])} in ${by}, and fields|${String(missing[0])} has no value` : null;
}
