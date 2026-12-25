/**
 * Which deals are new business, read from the client's own deal type field. Lookalikes built on renewals and expansions
 * find the wrong companies, so the ideal customer profile (ORCHID-745) and the audience map (ORCHID-746) both count new
 * business apart, by this one rule. A person's own word on which types are new business comes before it.
 */

export interface DealTypes {
  /** The deal field that says it. */
  field: string;
  newBusiness: string[];
  other: string[];
  unknown: string[];
  /** True once a person named the new-business values. */
  byPerson: boolean;
}

/** How the common CRMs and Clay name the field, best first, and the `fields.<concept>` names a person can map instead. */
export const DEAL_TYPE_FIELD = {
  concepts: ["deal_type", "opportunity_type"],
  names: ["opportunity type", "deal type", "type", "dealtype", "record type", "record type id", "opportunity record type"],
} as const;

const wordsOf = (s: string) => s.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

const OTHER_TYPE = /renew|expan|up ?sell|cross ?sell|add ?on|existing|upgrade|downgrade|extension|amend|churn|contraction/;
const NEW_TYPE = /\bnew\b|newbusiness|newlogo|acquisition/;
export const dealTypeOf = (value: string): "newBusiness" | "other" | "unknown" => (OTHER_TYPE.test(wordsOf(value)) ? "other" : NEW_TYPE.test(wordsOf(value)) ? "newBusiness" : "unknown");

/** The deal fields that may hold the type: the one a person mapped, else at most four by name, best first. */
export function dealTypeFields<F extends { id: string; name: string }>(fields: readonly F[], conceptOf: (id: string) => string | null): F[] {
  for (const c of DEAL_TYPE_FIELD.concepts) {
    const mapped = fields.find((x) => conceptOf(x.id) === c);
    if (mapped) return [mapped];
  }
  const rank = (x: F) => Math.min(...[x.name, x.id].map((s) => (DEAL_TYPE_FIELD.names as readonly string[]).indexOf(wordsOf(s))).map((i) => (i < 0 ? Infinity : i)));
  return fields.filter((x) => !x.name.startsWith("[GREENWARE]") && rank(x) < Infinity).sort((a, b) => rank(a) - rank(b)).slice(0, 4);
}

/** The field whose values say the most, and what each value is. `named` is what a person said the last time. Null with no field. */
export function readDealTypes(lists: ReadonlyArray<{ field: string; values: ReadonlyArray<{ value: string; count: number }> }>, named: DealTypes | null = null): DealTypes | null {
  const read = lists.map(({ field, values }) => {
    const mine = named?.byPerson && named.field === field ? named : null;
    // A type that appeared since the person named theirs is one nobody has judged.
    const kind = (v: string) => (mine ? (mine.newBusiness.includes(v) ? "newBusiness" : mine.other.includes(v) ? "other" : "unknown") : dealTypeOf(v));
    const of = (k: string) => values.filter((x) => kind(x.value) === k);
    return { known: [...of("newBusiness"), ...of("other")].reduce((s, x) => s + x.count, 0), types: { field, newBusiness: of("newBusiness").map((x) => x.value), other: of("other").map((x) => x.value), unknown: of("unknown").map((x) => x.value), byPerson: Boolean(mine) } };
  });
  return read.sort((a, b) => Number(b.types.byPerson) - Number(a.types.byPerson) || b.known - a.known)[0]?.types ?? null;
}
