/**
 * The record types of simulated Salesforce, and the one each deal of twin-records.ts has. Clay's synced deals call the
 * same thing `opportunity_type: rt_new_business`; Salesforce holds an Id, a DeveloperName and a label, and none of them
 * reads `rt_new_business`. Prefix 012 is general knowledge of Salesforce; the last three characters are the real
 * checksum of the first fifteen, as in an 18-character ID Salesforce gives out.
 */
interface RecordType {
  Id: string;
  Name: string;
  DeveloperName: string;
  SobjectType: string;
  IsActive: boolean;
}

/** Each checksum character says which of five characters are capitals (Object Reference: a "case-insensitive extension"). */
export const longId = (id: string): string =>
  id + [0, 5, 10].map((from) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ012345"[[...id.slice(from, from + 5)].reduce((bits, c, i) => bits | (/[A-Z]/.test(c) ? 1 << i : 0), 0)]).join("");

/** The first 15 characters of an 18-character ID, in the letter case its checksum gives; any other ID as it is. */
export function withCase(id: string): string {
  if (id.length !== 18) return id;
  const sums = [...id.slice(15).toUpperCase()].map((c) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ012345".indexOf(c));
  return [...id.slice(0, 15)].map((c, i) => (sums[Math.floor(i / 5)]! & (1 << (i % 5)) ? c.toUpperCase() : c.toLowerCase())).join("");
}

const type = (id: string, Name: string, DeveloperName: string, IsActive = true): RecordType => ({ Id: longId(id), Name, DeveloperName, SobjectType: "Opportunity", IsActive });

export const RECORD_TYPES: readonly RecordType[] = [
  type("0125g000000QkXt", "New Business", "New_Business"),
  type("0125g000000QkXy", "Expansion", "Expansion"),
  type("0125g000000QkY3", "Renewal (old)", "Renewal_Old", false),
];

const BY_DEAL_TYPE = new Map([["rt_new_business", "New_Business"], ["rt_expansion", "Expansion"]]);

/** The record type Id of a deal by Clay's `opportunity_type`, or null for a type this file doesn't know. */
export const recordTypeId = (opportunityType: unknown): string | null =>
  RECORD_TYPES.find((r) => r.DeveloperName === BY_DEAL_TYPE.get(String(opportunityType)))?.Id ?? null;
