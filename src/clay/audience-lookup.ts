/**
 * Clay's own Look up in Audiences. Written out here, so that gw starts without `fixtures/`: only simulated Clay reads
 * those, when it runs. A test holds this to the recording (fixtures/twin/recorded-handoff-actions.json).
 */
export const AUDIENCE_LOOKUP = {
  key: "lookup-in-audiences",
  packageId: "b1ab3d5d-b0db-4b30-9251-3f32d8b103c1",
  /** The input that names the fields to look records up by. A field's own input, `fields|<id>`, is there only once it is named here. */
  by: "fields|fieldsToFilterBy",
  /** Saved audiences to look in, by ID: the one input its `segmentFilters` shows, with fixed IDs only, and at most `maxAudiences`. */
  audiences: "segmentFilters|segmentIds",
  maxAudiences: 20,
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

/** The saved audiences a lookup is limited to, by ID: none when it searches every record, or why its inputs name them wrongly. `mapping` is the step's own, before a run fills it. */
export function lookupAudiences(mapping: Readonly<Record<string, unknown>>): { ids: string[]; issue: string | null } {
  const { key, audiences, maxAudiences } = AUDIENCE_LOOKUP;
  const wrong = (issue: string) => ({ ids: [], issue });
  const other = Object.keys(mapping).find((k) => k.startsWith("segmentFilters|") && k !== audiences);
  if (other) return wrong(`${key} has no input ${other}: the saved audiences to look in go in ${audiences}`);
  const set = mapping[audiences] as { type?: unknown; value?: unknown } | null | undefined;
  if (set === undefined) return { ids: [], issue: null };
  if (typeof set !== "object" || set?.type !== "static") return wrong(`${key} takes only fixed saved-audience IDs in ${audiences}, not a value from a step`);
  const ids = set.value ?? [];
  if (!Array.isArray(ids) || !ids.every((x) => typeof x === "string" && x.trim())) return wrong(`${key} takes a list of saved-audience IDs in ${audiences}, such as ["audseg_…"]`);
  return ids.length > maxAudiences ? wrong(`${key} names ${ids.length} saved audiences in ${audiences}, and it takes at most ${maxAudiences}`) : { ids, issue: null };
}
