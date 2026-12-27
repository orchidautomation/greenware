/**
 * The record types of simulated Salesforce. Salesforce holds an Id, a DeveloperName and a label for each. Clay's synced
 * `opportunity_type` holds whichever the client mapped, so a workspace of the twin holds one of them, as real ones do:
 * - the small one holds the Id (twin-records.ts), the case knowledge/synthesis/06-requirement-keys.md says to look out for
 * - the realistic one holds the label, `New Business`, which is no DeveloperName: that is `New_Business`
 * Prefix 012 is general knowledge of Salesforce; the last three characters are the real checksum of the first fifteen, as
 * in an 18-character ID Salesforce gives out.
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

export const NEW_BUSINESS = RECORD_TYPES[0]!.Id;
export const EXPANSION = RECORD_TYPES[1]!.Id;
