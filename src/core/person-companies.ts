/**
 * What Verify can check for a play that hands over people by their companies' owners (ORCHID-793): the companies a tested
 * person came with, and the owner the rep step was given, against what Clay itself lists for that person. Free reads.
 * Anything Clay doesn't answer clearly is "can't tell", never a match.
 */
import type { ClayCallResult } from "../clay/clayx.ts";
import { ownerKey } from "./reps.ts";

/** A tested person as their run had them: null for what the run doesn't show. */
export interface TestedPerson { id: string | null; companies: string[] | null; owners: string[] | null }
/** People by how the comparison went. `missed`: people Clay lists a company for that the run didn't get, and those companies. */
export interface Compared { same: number; several: number; unsure: number; missed: number; companies: number; otherOwner: number }

type Raw = Record<string, unknown>;
type Read = (calls: string[][]) => Promise<ClayCallResult[]>;
const IDS = 100;
const text = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? String(v) : "");

/** Records by ID. One that Clay didn't give isn't there. */
async function records(read: Read, entity: "people" | "companies", ids: readonly string[]): Promise<Map<string, Raw>> {
  const all = [...new Set(ids)];
  const calls = Array.from({ length: Math.ceil(all.length / IDS) }, (_, i) => ["audiences", "records", "get", "--entity-type", entity, "--ids", all.slice(i * IDS, (i + 1) * IDS).join(",")]);
  const out = new Map<string, Raw>();
  for (const r of calls.length ? await read(calls) : []) {
    const data = r.exitCode === 0 ? (r.json as { data?: unknown } | undefined)?.data : undefined;
    for (const x of Array.isArray(data) ? (data as Raw[]) : []) out.set(text(x?.recordId), x);
  }
  return out;
}

/** All companies Clay relates to this person, or null when it doesn't say, or says that there are more. */
function companiesIn(person: Raw | undefined): string[] | null {
  const related = person?.relatedRecords as { items?: unknown; hasMore?: unknown } | undefined;
  if (!Array.isArray(related?.items) || related.hasMore !== false) return null;
  return (related.items as Raw[]).filter((x) => x?.entityType === "COMPANIES" && x.relationship === "company_role").map((x) => text(x.recordId));
}

/** `wrong`: which of these people have a company the run didn't get, or another owner. */
export async function compareCompanies(read: Read, people: readonly TestedPerson[], ownerField: string): Promise<Compared & { wrong: number[] }> {
  const isId = (x: string | null): x is string => /^\d+$/.test(x ?? "");
  const known = await records(read, "people", people.flatMap((p) => (isId(p.id) ? [p.id] : [])));
  const listed = people.map((p) => companiesIn(known.get(p.id ?? "")));
  const companies = await records(read, "companies", listed.flatMap((x) => (x ?? []).filter(isId)));
  const out: Compared & { wrong: number[] } = { same: 0, several: 0, unsure: 0, missed: 0, companies: 0, otherOwner: 0, wrong: [] };
  people.forEach((p, i) => {
    const clay = listed[i];
    if (!clay || !p.companies) return void out.unsure++;
    const missing = clay.filter((x) => !p.companies!.includes(x)).length;
    if (missing) return void (out.missed++, (out.companies += missing), out.wrong.push(i));
    const fields = clay.map((x) => companies.get(x)?.fields as Raw | undefined);
    if (p.companies.length !== clay.length || !p.owners || fields.some((x) => !x || !(ownerField in x))) return void out.unsure++;
    const owners = new Set(fields.map((x) => ownerKey(text(x![ownerField]))).filter(Boolean));
    // First whether the step got the owners Clay has, however many: one left out makes a person of two owners look like one's.
    const used = new Set(p.owners.map(ownerKey).filter(Boolean));
    if (used.size !== owners.size || [...used].some((x) => !owners.has(x))) return void (out.otherOwner++, out.wrong.push(i));
    // The same different owners hold the person, so nobody got them whom this could confirm.
    if (owners.size > 1) return void out.unsure++;
    out.same++;
    if (clay.length > 1) out.several++;
  });
  return out;
}
