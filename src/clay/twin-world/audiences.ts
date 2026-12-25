import type { DealField, EntityType } from "../twin-records.ts";
import { JOB_TOPIC, OTHER_TITLES, STATED } from "./generate.ts";
import { SUFFIXES } from "./names.ts";

/** The fields and saved audiences of the realistic workspace, in the shapes `audiences fields list` and `audiences get` answer. */

const field = (entityType: EntityType) => (id: string, name: string, dataType: string, description = "") =>
  ({ id, name, entityType, dataType, hidden: false, fieldType: "scalar", description, isDefaultField: !id.startsWith("audf_"), isSystemField: false });
const company = field("companies");
const person = field("people");
export const FIELDS = [
  company("org_name", "Company Name", "text"), company("domain", "Domain", "url"), company("industry", "Industry", "text"), company("country", "Country", "text"), company("employees", "Employee Count", "number"),
  company("audf_lifecycle", "Lifecycle Stage", "text", "Synced nightly from the CRM's account type. Owned by RevOps."),
  company("audf_customer", "Active Customer", "boolean", "Ticked by hand"),
  company("audf_owner", "Account Owner ID", "text", "The CRM's user id"),
  company("audf_parent", "Parent Company Domain", "url", "Set when another company buys this one"),
  company("audf_crm_id", "CRM Account ID", "text"),
  company("audf_experiment", "Experiment Group", "text"),
  person("first_name", "First Name", "text"), person("last_name", "Last Name", "text"), person("email", "Email", "email"), person("job_title", "Job Title", "text"), person("company_domain", "Company Domain", "url"), person("country", "Country", "text"),
  person("audf_buying_role", "Buying Role", "text", "What the person did in their company's deal: Champion, Decision Maker or End User"),
  // Blank on nearly half of the people. ASSUMED: a blank box is not an unticked one, so `audf_opt_out = false` leaves those people out.
  person("audf_opt_out", "Email Opt-Out", "boolean"),
  person("audf_last_contacted", "Last Contacted", "date"),
  person("audf_prev_domain", "Previous Company Domain", "url"),
  person("audf_job_changed", "Job Change Date", "date"),
  person("audf_lead_source", "Lead Source", "text"),
  person("audf_requested", "Demo Requested At", "date"),
];

/** ASSUMED beyond the small workspace's fields: that a CRM's deal name, created date and loss reason sync as deal fields under these ids. */
export const DEAL_FIELDS: DealField[] = [
  { id: "deal_name", name: "Deal Name", dataType: "text" },
  { id: "stage", name: "Stage", dataType: "text" },
  { id: "opportunity_type", name: "Opportunity Type", dataType: "text" },
  { id: "owner_id", name: "Owner ID", dataType: "text" },
  { id: "created_date", name: "Created Date", dataType: "date" },
  { id: "close_date", name: "Close Date", dataType: "date" },
  { id: "amount", name: "Amount", dataType: "number" },
  { id: "is_closed", name: "Is Closed", dataType: "boolean" },
  { id: "is_won", name: "Is Won", dataType: "boolean" },
  { id: "loss_reason", name: "Loss Reason", dataType: "text" },
];

type Filter = { type: "GroupOp"; combinationMode: "And" | "Or"; items: object[] };
const group = (combinationMode: "And" | "Or", ...items: object[]): Filter => ({ type: "GroupOp", combinationMode, items });
const leaf = (root: string, entityType: string) => (id: string, operator: string, value?: unknown, more: object = {}) =>
  ({ type: "BinOp", key: id, dataPath: [root, "field", id], operator, ...(value === undefined ? {} : { value }), entityType, ...more });
const co = leaf("account_entity_field_values", "ACCOUNT");
const pe = leaf("contact_entity_field_values", "CONTACT");
const deal = leaf("opportunity", "CUSTOM");
const last = (value: number) => [value, { timeUnit: "day" }] as const;
const any = (make: (v: string) => object, values: readonly string[]) => group("Or", ...values.map(make));

/**
 * What an audience is to someone choosing one. `right`: it holds what its name says. `lies`: it does not.
 * `disagrees`: one of several customer lists, and not the right one. `test`, `draft`, `everyone`: never a source or a
 * suppression list. `list`: an ordinary cut that is what it says.
 */
export type Standing = "right" | "lies" | "disagrees" | "test" | "draft" | "everyone" | "list";
export interface WorldAudience { id: string; name: string; entityType: EntityType; description: string | null; filter: Filter; standing: Standing; why: string }

const audiences: WorldAudience[] = [];
/** Ids look like Clay's (`audseg_` and letters or digits) and say nothing about the audience. */
const add = (entityType: EntityType, name: string, filter: Filter, standing: Standing = "list", why = "", description: string | null = null) =>
  audiences.push({ id: `audseg_${((audiences.length + 11) * 7_919_993).toString(36)}`, name, entityType, description, filter, standing, why });

const won = [deal("stage", "Equal", "Closed Won")];
add("companies", "Customers", group("And", co("audf_lifecycle", "Equal", "Customer")), "right", "Every current customer, by the CRM's own account type. Agrees with the deals", "Current customers, synced from the CRM. Owner: RevOps");
add("companies", "Active Customers", group("And", co("audf_customer", "True")), "disagrees", "The box is ticked by hand: it misses recent customers and still holds some who left");
add("companies", "Customers (Closed Won)", group("And", ...won), "disagrees", "Any company that ever had a won deal, so it holds customers who left");
add("companies", "All customers - US", group("And", co("audf_lifecycle", "Contain", "Customer"), co("country", "Equal", "United States")), "disagrees", "\"Contains Customer\" also matches Former Customer, and it leaves out every other country");
add("companies", "Closed Won - Last 45 Days", group("And", ...won, deal("close_date", "WithinLast", ...last(45))), "right", "What it says: but renewals and expansions outnumber new business in it, so it is not a list of new customers");
add("companies", "New Logos - Last 90 Days", group("And", ...won, deal("close_date", "WithinLast", ...last(365))), "lies", "It takes a year, not 90 days, and any won deal, renewals included", "New customers signed this quarter");
add("companies", "Open Pipeline", group("And", deal("is_closed", "False")), "right", "Every company with an open deal on its own record");
add("companies", "Open Opps", group("And", deal("stage", "Equal", "Proposal")), "lies", "Only one of the four open stages");
add("companies", "Closed Lost - Re-engage", group("And", deal("is_closed", "True"), deal("is_won", "False")), "lies", "Every deal not won: rejected ones, lost renewals, companies in play again, and ones that are customers now");
add("companies", "ICP - Tier 1", group("And", any((v) => co("industry", "Equal", v), STATED.industries), any((v) => co("country", "Equal", v), STATED.countries), co("employees", "GreaterThanOrEqual", 200), co("employees", "LessThanOrEqual", 2000)), "right", "The profile the client states, which its new business contradicts", "Ideal customer profile, agreed at kickoff");
add("companies", "Trials", group("And", co("audf_lifecycle", "Equal", "Trial")), "test", "Companies trying the product now: each has an open deal");
add("companies", "Outbound test - control", group("And", co("audf_experiment", "Equal", "control")), "test", "Held out of outreach on purpose", "Control group. Do not contact until the test ends");
add("companies", "Outbound test - treatment", group("And", co("audf_experiment", "Equal", "treatment")), "test", "The other half of the test");
add("companies", "DRAFT - EMEA expansion", group("And", co("country", "Equal", "Germany")), "draft", "Unfinished: one country of the region", "WIP, do not use");
add("companies", "Untitled audience", group("And"), "everyone", "No filter: every company");
add("companies", "Target Accounts 2026", group("And"), "everyone", "No filter, whatever the name says: every company, customers included");
add("companies", "Partners", group("And", co("audf_lifecycle", "Equal", "Partner")), "right", "Partners only: competitors are not in it");
add("companies", "Hiring technicians", group("And", co("industry", "Equal", "Construction")), "lies", `It cuts by industry. Job posts for a ${JOB_TOPIC} are signal events, which no audience here reads`);
for (const industry of Object.keys(SUFFIXES)) add("companies", industry, group("And", co("industry", "Equal", industry)));
for (const country of ["United States", "Canada", "United Kingdom", "Germany", "Australia"]) {
  add("companies", `${country} - under 200`, group("And", co("country", "Equal", country), co("employees", "LessThan", 200)));
  add("companies", `${country} - 200+`, group("And", co("country", "Equal", country), co("employees", "GreaterThanOrEqual", 200)));
}
for (const industry of STATED.industries) for (const country of STATED.countries) add("companies", `${industry} - ${country}`, group("And", co("industry", "Equal", industry), co("country", "Equal", country)));
add("companies", "No owner", group("And", co("audf_owner", "Empty")));
add("companies", "Missing employee count", group("And", co("employees", "Empty")));
add("companies", "Missing industry", group("And", co("industry", "Empty")));
add("companies", "Enterprise", group("And", co("employees", "GreaterThan", 1000)));
add("companies", "SMB", group("And", co("employees", "LessThan", 50)));
add("companies", "Has parent company", group("And", co("audf_parent", "NotEmpty")));
add("companies", "Former customers", group("And", co("audf_lifecycle", "Equal", "Former Customer")), "right", "Customers who left");

add("people", "Email opt-outs", group("And", pe("audf_opt_out", "True")), "right", "Every record opted out. A second record of the same person may not be");
add("people", "Contacted - last 30 days", group("And", pe("audf_last_contacted", "WithinLast", ...last(30))), "right", "Everyone contacted recently", "Suppress from outbound");
add("people", "Do not contact", group("And", pe("audf_opt_out", "True"), pe("country", "Equal", "Germany")), "lies", "Only the opt-outs in Germany");
add("people", "Champions", group("And", pe("audf_buying_role", "Equal", "Champion")), "right", "Everyone marked a champion, wherever they work now");
add("people", "Champions who moved", group("And", pe("audf_buying_role", "Equal", "Champion"), pe("audf_job_changed", "NotEmpty")), "right", "Every champion who changed jobs, however long ago, including to customers");
add("people", "Demo requests", group("And", pe("audf_lead_source", "Equal", "Demo Request")), "right", "Every demo request ever, not only this week's");
add("people", "Decision makers", group("And", pe("audf_buying_role", "Equal", "Decision Maker")));
add("people", "Test contacts", group("And", pe("first_name", "Equal", "Test")), "test", "Form tests");
add("people", "Untitled audience", group("And"), "everyone", "No filter: every person");
for (const source of ["Webinar", "Trade Show", "List Import", "Newsletter"]) add("people", `Source - ${source}`, group("And", pe("audf_lead_source", "Equal", source)));
for (const title of OTHER_TITLES.slice(0, 4)) add("people", title, group("And", pe("job_title", "Equal", title)));
add("people", "No email", group("And", pe("email", "Empty")));

export const AUDIENCES: readonly WorldAudience[] = audiences;
