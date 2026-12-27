import { type Deal, SMALL, type TwinWorld } from "../twin-records.ts";

/**
 * The small workspace as a client has it whose deals say nothing of who owns them (`GW_TWIN_WORKSPACE=company-owners`,
 * ORCHID-793): the deals hold only Clay's own fields, each company has its owner's CRM ID, and no Clay user is linked to
 * the CRM. One owner has about 96% of the companies, as a CRM's default owner does; fifty others share the rest, and
 * three have none. Four people have two companies each, two of them companies of different owners, and one person has none. That is the shape a real workspace with Salesforce connected had. ASSUMED: the ids of the deal fields that
 * the small workspace doesn't list.
 */
export const COMPANY_OWNERS = "company-owners";

/** The CRM's default owner: nobody's name, and nearly every company. */
export const DEFAULT_OWNER = "005SIM000000099AAA";
/** Forty-eight more owners, each with one company. With Riley and Sam that is fifty. */
const OTHERS = Array.from({ length: 48 }, (_, i) => `005SIM000000${String(i + 101)}AAA`);
/** Companies of the default owner: about 96% of all. */
const DEFAULTS = 1_640;

/** The two users of the simulated CRM (twin-crm.ts). */
const RILEY = "005SIM000000001AAA";
const SAM = "005SIM000000002AAA";
export const OWNER_FIELD = { id: "sfdc_owner_id", name: "Salesforce Owner ID", entityType: "companies", dataType: "text", hidden: false, fieldType: "scalar", description: "", isDefaultField: true, isSystemField: false };

const OWNERS: Record<number, string | null> = { 101: RILEY, 102: SAM, 103: null };
const PROSPECTS = [["Thunderbolt", RILEY], ["Redkite", RILEY], ["Pinecrest", null], ["Larkspur Supply", null]] as const;

/** Four more people, each at a second company too: owners Riley and Sam, Riley twice, Sam and nobody, Riley and the default owner. */
const PEOPLE = [
  { id: 104, at: "northwind.example", also: 102, name: ["Noor", "Haddad"], title: "Head of Procurement" },
  { id: 105, at: "northwind.example", also: 104, name: ["Tomas", "Reyes"], title: "Finance Director" },
  { id: 106, at: "globex.example", also: 103, name: ["Ines", "Holt"], title: "Operations Manager" },
  { id: 107, at: "northwind.example", also: 1_049, name: ["Kofi", "Mensah"], title: "Chief of Staff" },
] as const;

/** Somebody Clay has no company for. */
const ALONE = { id: 108, fields: { first_name: "Lena", last_name: "Brandt", email: null, job_title: "Consultant", company_domain: null, country: "United States" } };

/** The client's saved audience (audseg_closedwon45d): the two companies with a won deal, Riley's and Sam's. Its recording in the small workspace has no condition. */
export const SOURCE_FILTER = { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", key: "is_won", dataPath: ["opportunity", "field", "is_won"], operator: "True", entityType: "CUSTOM" }] };

let made: TwinWorld | undefined;
export const companyOwnersWorld = (): TwinWorld => (made ??= build());
function build(): TwinWorld {
  const more = [...OTHERS, ...Array.from({ length: DEFAULTS }, () => DEFAULT_OWNER)];
  const companies = [
    ...SMALL.records.companies.map((c) => ({ ...c, fields: { ...c.fields, [OWNER_FIELD.id]: OWNERS[c.id] ?? null } })),
    ...PROSPECTS.map(([name, owner], i) => ({ id: 104 + i, fields: { org_name: name, domain: `${name.split(" ")[0]!.toLowerCase()}.example`, industry: "Software Development", country: "United States", employees: 240, origin_source_id: "2888755680", [OWNER_FIELD.id]: owner } })),
    ...more.map((owner, i) => ({ id: 1_001 + i, fields: { org_name: `Account ${i + 1}`, domain: `account-${i + 1}.example`, industry: "Manufacturing", country: "Canada", employees: 40, origin_source_id: "2888755680", [OWNER_FIELD.id]: owner } })),
  ];
  const deals = (now: number): Deal[] => {
    const known = SMALL.deals(now).map(({ fields: { owner_id: _, ...fields }, ...d }) => ({ ...d, fields }));
    return [...known, { id: 304, companyId: 102, fields: { ...known[1]!.fields, stage: "Proposal", amount: 20000, is_closed: false, is_won: false } }];
  };
  return {
    ...SMALL,
    records: { companies, people: [...SMALL.records.people, ...PEOPLE.map(({ id, at, name: [first, last], title }) => ({ id, fields: { first_name: first, last_name: last, email: `${first.toLowerCase()}@${at}`, job_title: title, company_domain: at, country: "United States" } })), ALONE] },
    alsoAt: Object.fromEntries(PEOPLE.map((x) => [x.id, [x.also]])),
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
