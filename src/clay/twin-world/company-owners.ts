import { type Deal, SMALL, type TwinWorld } from "../twin-records.ts";

/**
 * The small workspace as a client has it whose deals say nothing of who owns them (`GW_TWIN_WORKSPACE=company-owners`,
 * ORCHID-793): the deals hold only Clay's own fields, each company has its owner's CRM ID, and no Clay user is linked to
 * the CRM. That is the shape a real workspace with Salesforce connected had. ASSUMED: the ids of the deal fields that
 * the small workspace doesn't list.
 */
export const COMPANY_OWNERS = "company-owners";

/** The two users of the simulated CRM (twin-crm.ts). */
const RILEY = "005SIM000000001AAA";
const SAM = "005SIM000000002AAA";
export const OWNER_FIELD = { id: "sfdc_owner_id", name: "Salesforce Owner ID", entityType: "companies", dataType: "text", hidden: false, fieldType: "scalar", description: "", isDefaultField: true, isSystemField: false };

const OWNERS: Record<number, string | null> = { 101: RILEY, 102: SAM, 103: null };
const PROSPECTS = [["Thunderbolt", RILEY], ["Redkite", RILEY], ["Pinecrest", null], ["Larkspur Supply", null]] as const;

export function companyOwnersWorld(): TwinWorld {
  const companies = [
    ...SMALL.records.companies.map((c) => ({ ...c, fields: { ...c.fields, [OWNER_FIELD.id]: OWNERS[c.id] ?? null } })),
    ...PROSPECTS.map(([name, owner], i) => ({ id: 104 + i, fields: { org_name: name, domain: `${name.split(" ")[0]!.toLowerCase()}.example`, industry: "Software Development", country: "United States", employees: 240, origin_source_id: "2888755680", [OWNER_FIELD.id]: owner } })),
  ];
  const deals = (now: number): Deal[] => {
    const known = SMALL.deals(now).map(({ fields: { owner_id: _, ...fields }, ...d }) => ({ ...d, fields }));
    return [...known, { id: 304, companyId: 102, fields: { ...known[1]!.fields, stage: "Proposal", amount: 20000, is_closed: false, is_won: false } }];
  };
  return {
    ...SMALL,
    records: { ...SMALL.records, companies },
    dealFields: [
      { id: "deal_name", name: "Deal Name", dataType: "text" },
      ...SMALL.dealFields.filter((x) => x.id !== "owner_id"),
      { id: "created_date", name: "Created Date", dataType: "date" }, { id: "source", name: "Source", dataType: "text" },
    ],
    deals,
  };
}

/** The reads about Clay's users, which the other simulated workspaces don't model: one person, linked to nobody in the CRM. */
export function usersRead(key: string): object | undefined {
  if (key === "users list") return { data: [{ id: "1001", name: "Demo User", email: "demo@example.com", role: "workspace-admin", status: "active" }] };
  return key === "users external-ids" ? { identities: [] } : undefined;
}
