import { longId, RECORD_TYPES } from "../twin-record-types.ts";
import type { TwinWorld } from "../twin-records.ts";
import { type Generated, REPS } from "./generate.ts";

/** This client still sells renewals, beside the type it no longer uses. */
const TYPES = [...RECORD_TYPES, { Id: longId("0125g000000QkY8"), Name: "Renewal", DeveloperName: "Renewal", SobjectType: "Opportunity", IsActive: true }];

/**
 * The realistic workspace in the simulated CRM, in the tables twin-crm.ts reads: the same accounts, contacts, deals and
 * reps as its Audiences, by the same ids. This is where a rep's name is, and whether they still work there.
 */
export function crmOf(g: Generated, on: (ago: number) => string): NonNullable<TwinWorld["crm"]> {
  const once = <T>(make: () => T) => {
    let made: T | undefined;
    return () => (made ??= make());
  };
  const accounts = g.companies.filter((c) => c.crmId);
  const account = new Map([...accounts].reverse().map((c) => [c.domain, c] as const));
  const id = (prefix: string, n: number) => `${prefix}SIM${String(n).padStart(9, "0")}AAA`;
  const person = (p: Generated["people"][number]) => ({ FirstName: p.first, LastName: p.last, Name: `${p.first} ${p.last}`, Email: p.email });
  return {
    User: once(() => REPS.map((r) => ({ Id: r.id, FirstName: r.first, LastName: r.last, Name: `${r.first} ${r.last}`, Email: r.email, IsActive: r.active, Title: r.title }))),
    Account: once(() => accounts.map((c) => ({ Id: c.crmId, Name: c.name, Website: c.domain && `https://www.${c.domain}`, OwnerId: c.owner?.id ?? null, NumberOfEmployees: c.employees, Industry: c.industry, BillingCountry: c.country }))),
    Contact: once(() => g.people.filter((p) => account.has(p.domain) && p.source !== "Demo Request").map((p) => ({ Id: id("003", p.id), ...person(p), Title: p.title, AccountId: account.get(p.domain)!.crmId, OwnerId: account.get(p.domain)!.owner?.id ?? null }))),
    // A demo request is a lead until someone works it, and no lead has an owner yet.
    Lead: once(() => g.people.filter((p) => p.source === "Demo Request").map((p) => ({ Id: id("00Q", p.id), ...person(p), Company: account.get(p.domain)?.name ?? null, Website: p.domain && `https://www.${p.domain}`, Status: "Open", IsConverted: false, OwnerId: null }))),
    Opportunity: once(() => g.deals.map((d) => ({
      Id: id("006", d.id), Name: d.name, AccountId: d.company?.crmId ?? null, OwnerId: d.owner?.id ?? null, StageName: d.stage, Type: d.type, IsClosed: d.isClosed, IsWon: d.isWon, Amount: d.amount, CloseDate: on(d.closed),
      RecordTypeId: TYPES.find((t) => t.Name === d.type)!.Id, CreatedDate: `${on(d.created)}T15:00:00.000+0000`,
    }))),
    RecordType: () => TYPES.map((t) => ({ ...t })),
    Task: once(() => g.deals.filter((d) => !d.isClosed && d.company?.crmId).slice(0, 12).map((d, i) => ({ Id: id("00T", i + 1), Subject: `Follow up: ${d.name}`, Status: "Not Started", Priority: "Normal", IsClosed: false, WhatId: d.company!.crmId, WhoId: null, OwnerId: d.owner?.id ?? null }))),
  };
}
