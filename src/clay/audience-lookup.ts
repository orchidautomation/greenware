/**
 * Clay's own Look up in Audiences. Written out here, so that gw starts without `fixtures/`: only simulated Clay reads
 * those, when it runs. A test holds this to the recording (fixtures/twin/recorded-handoff-actions.json).
 */
export const AUDIENCE_LOOKUP = {
  key: "lookup-in-audiences",
  packageId: "b1ab3d5d-b0db-4b30-9251-3f32d8b103c1",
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
