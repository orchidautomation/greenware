/** Customer profiles as clients word them, for the checks on how they are read (ORCHID-745). All are invented. */
import type { z } from "zod";
import type { AgentReading } from "../src/core/icp-reading.ts";

export const US = "United States";
export const CA = "Canada";
export const [CO, RE, SW] = ["construction", "retail", "computer software"] as const;
export const INDUSTRIES = [CO, RE, SW, "field services"];

/** What each rules out, and what may never be a target or a suggestion. */
export const RULED_OUT: Array<[text: string, never: string[]]> = [
  ["Construction, 50-500 employees, everywhere but Canada", [CA]],
  ["Construction, 50-500 employees, anywhere but Canada", [CA]],
  ["Non-US construction companies, 50-500 employees", [US]],
  ["Construction, 50-500 employees, ex-US", [US]],
  ["United States, 50-500 employees, with the exception of retail", [RE]],
  ["United States, 50-500 employees; construction excluded", [CO]],
  ["United States; construction is excluded", [CO]],
  ["Construction in the United States; Canada is off limits", [CA]],
  ["Canada, France are off limits; construction in the United States", [CA, "France"]],
  ["Construction in the United States, 50-500 employees, unless they are retail", [RE]],
  ["United States; anything but construction", [CO]],
  ["United States; skip construction", [CO]],
  ["United States. Stay away from construction", [CO]],
  ["United States minus construction", [CO]],
  ["United States, apart from construction", [CO]],
  ["United States, aside from retail", [RE]],
  ["Construction rather than retail, United States", [RE]],
  ["Construction instead of retail, United States", [RE]],
  ["United States. Construction is not a fit", [CO]],
  ["United States; construction is out of scope", [CO]],
  ["United States; retail isn’t a good fit", [RE]],
  ["Construction in the United States. We don't sell to retail", [RE]],
  ["Construction in the United States (no retail)", [RE]],
  ["Neither retail nor construction, United States", [RE, CO]],
  ["Construction, 50-500 employees; exclude software", [SW]],
  ["Construction in the United States. Canada is a stretch", [CA]],
  ["Construction in the United States. We lose in Canada", [CA]],
  ["Formerly retail; construction in the United States", [RE]],
  ["Negative ICP: retail; construction", [RE]],
  ["Poor fit: retail, Canada", [RE, CA]],
  ["Do-not-target: retail", [RE]],
  ["Red flags: Canada", [CA]],
  ["Disqualifiers: retail", [RE]],
  ["Avoid: Canada", [CA]],
  ["Construction in the United States, 50-500 employees. Not a fit\nRetail", [RE]],
  ["Construction, United States\nRed flags\nRetail\nCanada", [RE, CA]],
  // A heading gw doesn't know says nothing good about its lines.
  ["- Construction, United States\n\n**Not a fit**\n- Retail\n- Canada", [RE, CA]],
  ["- Construction, United States\n\n**Exclusions**\n- Retail\n- Canada", [RE, CA]],
  ["- Construction, United States\n\nWe lose here\n- Retail\n- Canada", [RE, CA]],
  ["- Construction, United States\n\n## Graveyard\nRetail\n\nCanada", [RE, CA]],
  ["- Construction, United States\n- Tier 3\n  - Retail\n  - Canada", [RE, CA]],
  ["Tier 1: construction, United States. Tier 3: retail, Canada", [RE, CA]],
  ["| Attribute | Target | Avoid |\n|---|---|---|\n| Industry | Construction | Retail |\n| Country | US | Canada |", [RE, CA]],
  ["| Attribute | Target | Someday |\n|---|---|---|\n| Industry | Construction | Retail |\n| Country | US | Canada |", [RE, CA]],
  // Laid out so the "no" and what it rules out are apart.
  ["Construction companies in the United States, 50-500 employees.\n\nNot a fit:\n\nRetail, Canada", [RE, CA]],
  ["Construction, United States.\n\nNot a fit:\n\nRetail\n\nCanada", [RE, CA]],
  ["Construction, United States.\n\nTier 3:\n\nRetail\n- Canada", [RE, CA]],
  ["Construction, United States.\nWe do not sell to companies in retail,\nCanada or France.", [RE, CA, "France"]],
  ["Construction, United States.\nWe do not sell to companies in\nretail or\n\nCanada.", [RE, CA]],
  ["Construction, United States.\nWe never sell to anyone in the wide world of retail, whoever asks\nCanada and France come up often", [RE, CA, "France"]],
  ["- Construction, United States\n- Never retail,\n  Canada", [RE, CA]],
  ["Construction, United States\nNo retail\nCanada", [RE, CA]],
  ["- Construction, United States\n- Avoid:\n- Retail\n- Canada", [RE, CA]],
  ["- Construction\n- Avoid:\n- Retail\n- Countries: Canada", [RE, CA]],
  ["- Construction, United States\n- Avoid:\n  - Retail\n- Canada", [RE, CA]],
  ["Avoid:\n- Retail\nCanada", [RE, CA]],
  ["Construction in the United States. North America excl. Canada", [CA]],
  ["Construction. North America ex. Canada", [CA]],
  ["Construction, excl. Canada", [CA]],
  ["Construction in the United States, 50-500 employees. Retail. Not a fit.", [RE]],
  ["Construction in the United States, 50-500 employees. Not a fit. Retail.", [RE]],
  ["Construction in the United States.\nRetail.\nNot a fit.", [RE]],
  ["Construction in the United States.\n\nNever.\nRetail and Canada", [RE, CA]],
  ["- Construction in the United States\n- Canada\n- Not a fit", [CA]],
  ["Construction in the United States. Retail. We don't sell to them.", [RE]],
  ["Construction in the United States. Retail. Hard pass.", [RE]],
  ["| Industry | Sell? |\n|---|---|\n| Construction | yes |\n| Retail | no |", [RE]],
  // The "no" beside, under, over or after its market.
  ["- Construction, United States\n- Retail\n  - Not for us", [RE]],
  ["- Construction, United States\n- Canada\n  - we never sell there", [CA]],
  ["Construction, United States\nCanada: none", [CA]],
  ["Construction, United States\nCanada: no", [CA]],
  ["| Country | Sell |\n|---|---|\n| US | yes |\n| Canada | none |", [CA]],
  ["| Country | Accounts |\n|---|---|\n| Canada | - |", [CA]],
  ["| Country | Accounts |\n|---|---|\n| Canada | |", [CA]],
  ["Construction, United States\nRetail\nCanada\n(we don't sell to these)", [RE, CA]],
  ["Construction in the United States. We avoid retail. Also Canada.", [RE, CA]],
  ["Construction, United States\n❌ Canada", [CA]],
  ["Construction, United States\n✗ Retail", [RE]],
  ["Construction, United States\nCanada 👎", [CA]],
  ["Construction, United States, ~~Canada~~", [CA]],
  ["Construction, United States, <s>Canada</s>", [CA]],
  ["Construction, United States, -Canada", [CA]],
  ["Construction, United States, Canada?", [CA]],
  ["Construction, United States\n[ ] Canada", [CA]],
  ["Construction, United States. Maybe Canada", [CA]],
  ["Construction, United States. Canada later", [CA]],
  // One heading further away.
  ["Retail\nCanada\n\n## Never", [RE, CA]],
  ["## Never\n### Countries\n- Canada", [CA]],
  ["## Canada\n### Accounts\nnone", [CA]],
  ["## Canada\n### Accounts\n- Retail, never", [RE, CA]],
  ["**Canada**\nnone\n\n**United States**\nConstruction", [CA]],
  ["**Not a fit**\n- Retail\n\n**Countries**\n- Canada", [RE, CA]],
  ["Never:\nCountries:\n- Canada", [CA]],
  ["## Target\n- Construction\n- Canada\n\n## Notes\nWe no longer sell to these.", [CA]],
  ["## Exclude\n- Retail\n\n### Countries\n- Canada", [RE, CA]],
];

type Entry = z.input<typeof AgentReading>["clauses"][number];
const target = (quote: string, more: Omit<Entry, "quote" | "means"> = {}): Entry => ({ quote, means: "target", ...more });
const never = (quote: string, more: Omit<Entry, "quote" | "means"> = {}): Entry => ({ quote, means: "never", ...more });

export interface Profile {
  text: string;
  /** The industry names the client's companies hold in Clay. */
  clay: string[];
  /** What an onboarding agent that follows its prompt writes. By hand: no model runs in a test. */
  clauses: Entry[];
  /** The limits a yes should save, as "size | countries | industries". */
  limits: string;
  /** Industries and countries it rules out. */
  never: string[];
  /** The sentence a person is still asked about, because part of it is nothing the client's data can say. */
  asks?: string;
}
/** The ten ordinary profiles of the independent review. gw's own reader needed help with nine of them. */
export const TEN: Profile[] = [
  {
    text: "B2B SaaS companies in North America with 50-500 employees, Series A to C, selling into mid-market. Buyers: VP Sales, RevOps.",
    clay: ["Computer Software", "Internet", "Construction"],
    clauses: [target("B2B SaaS companies", { industries: ["Computer Software"] }), target("in North America", { countries: ["United States", "Canada"] }), target("with 50-500 employees", { size: "50-500" })],
    limits: "50-500 | United States,Canada | computer software", never: [],
    // Without any other limit in it, all of it is asked about.
    asks: "B2B SaaS companies in North America with 50-500 employees, Series A to C, selling into mid-market. Buyers: VP Sales, RevOps.",
  },
  {
    text: "Commercial HVAC and construction contractors in the US, 20-200 employees, running ServiceTitan. No residential-only shops.",
    clay: ["Construction", "Consumer Services"],
    clauses: [target("Commercial HVAC and construction contractors", { industries: ["Construction"] }), target("in the US", { countries: ["United States"] }), target("20-200 employees", { size: "20-200" }), never("No residential-only shops.")],
    limits: "20-200 | United States | construction", never: [], asks: "Commercial HVAC and construction contractors in the US, 20-200 employees, running ServiceTitan.",
  },
  {
    text: "Mid-market manufacturers (200-2,000 employees) in the US and Canada. Must have an in-house IT team. Exclude government and non-profits.",
    clay: ["Industrial Manufacturing", "Government Administration", "Nonprofit Organization Management"],
    clauses: [target("Mid-market manufacturers", { industries: ["Industrial Manufacturing"] }), target("(200-2,000 employees)", { size: "200-2,000" }), target("in the US and Canada", { countries: ["United States", "Canada"] }), never("Exclude government and non-profits.", { industries: ["Government Administration", "Nonprofit Organization Management"] })],
    limits: "200-2000 | United States,Canada | industrial manufacturing", never: ["government administration", "nonprofit organization management"],
    // What stands beside the phrase may say how its limits go together, and gw can't read that it doesn't.
    asks: "Mid-market manufacturers (200-2,000 employees) in the US and Canada. Must have an in-house IT team.",
  },
  {
    text: "Independent insurance agencies, 10-100 employees, US only. The decision maker is the agency principal.",
    clay: ["Insurance", "Banking"],
    clauses: [target("Independent insurance agencies", { industries: ["Insurance"] }), target("10-100 employees", { size: "10-100" }), target("US only", { countries: ["United States"] })],
    limits: "10-100 | United States | insurance", never: [],
    // Commas between its limits, and more said beside them.
    asks: "Independent insurance agencies, 10-100 employees, US only. The decision maker is the agency principal.",
  },
  {
    text: "DTC ecommerce and retail brands doing $5M-$50M in revenue on Shopify Plus, US and UK. Not a fit: dropshippers, marketplaces.",
    clay: ["Retail", "Consumer Goods", "Internet"],
    clauses: [target("DTC ecommerce and retail brands", { industries: ["Retail", "Consumer Goods"] }), target("US and UK", { countries: ["US", "United Kingdom"] }), never("Not a fit: dropshippers, marketplaces.", { about: ["industries"] })],
    limits: " | United States,United Kingdom | consumer goods,retail", never: [], asks: "DTC ecommerce and retail brands doing $5M-$50M in revenue on Shopify Plus, US and UK.",
  },
  {
    text: "Medical practices and multi-site clinics, 100-1,000 employees, United States. We don't sell to hospitals.",
    clay: ["Medical Practice", "Hospital & Health Care"],
    clauses: [target("Medical practices and multi-site clinics", { industries: ["Medical Practice"] }), target("100-1,000 employees", { size: "100-1,000" }), target("United States", { countries: ["United States"] }), never("We don't sell to hospitals.", { industries: ["Hospital & Health Care"] })],
    limits: "100-1000 | United States | medical practice", never: ["hospital & health care"],
    // Clay names the first of the two, and only the agent says what the second is.
    asks: "Medical practices and multi-site clinics, 100-1,000 employees, United States.",
  },
  {
    text: "Staffing and recruiting firms, 11-200 employees, US, UK and Australia. Hiring at least 5 recruiters right now is a strong signal.",
    clay: ["Staffing and Recruiting", "Human Resources"],
    clauses: [target("Staffing and recruiting firms", { industries: ["Staffing and Recruiting"] }), target("11-200 employees", { size: "11-200" }), target("US, UK and Australia", { countries: ["United States", "United Kingdom", "Australia"] })],
    limits: "11-200 | United States,United Kingdom,Australia | staffing and recruiting", never: [],
    // Commas between its limits, and more said beside them.
    asks: "Staffing and recruiting firms, 11-200 employees, US, UK and Australia. Hiring at least 5 recruiters right now is a strong signal.",
  },
  {
    text: "**Firmographics**\n- Industry: Logistics, Transportation\n- Size: 50-1,000 employees\n- Geo: US, Canada\n\n**Signals**\n- Recently raised funding\n- Hiring SDRs\n\n**Disqualifiers**\n- Freight brokers under 20 people\n- Current customers",
    clay: ["Logistics and Supply Chain", "Transportation", "Package and Freight Delivery"],
    clauses: [target("Industry: Logistics, Transportation", { industries: ["Logistics and Supply Chain", "Transportation"] }), target("Size: 50-1,000 employees", { size: "50-1,000" }), target("Geo: US, Canada", { countries: ["United States", "Canada"] }), never("Freight brokers under 20 people", { about: ["industries"], size: "under 20 people" }), never("Current customers")],
    limits: "50-1000 | United States,Canada | logistics and supply chain,transportation", never: [],
  },
  {
    text: "Construction companies with 51-500 employees in the United States. They have field crews and still run scheduling on spreadsheets. Best customers: general contractors and specialty trades.",
    clay: ["Construction", "Building Materials"],
    clauses: [target("Construction companies", { industries: ["Construction"] }), target("with 51-500 employees", { size: "51-500" }), target("in the United States", { countries: ["United States"] })],
    limits: "51-500 | United States | construction", never: [],
    asks: "Construction companies with 51-500 employees in the United States. They have field crews and still run scheduling on spreadsheets. Best customers: general contractors and specialty trades.",
  },
  {
    text: "Accounting firms and law firms in the US with 20 to 500 employees. Exclude agencies and solo practitioners.",
    clay: ["Accounting", "Law Practice", "Marketing and Advertising"],
    clauses: [target("Accounting firms and law firms", { industries: ["Accounting", "Law Practice"] }), target("in the US", { countries: ["United States"] }), target("with 20 to 500 employees", { size: "20 to 500 employees" }), never("Exclude agencies and solo practitioners.", { about: ["industries", "size"] })],
    // "Firms" said twice: the country may be only the law firms'.
    limits: "20-500 | United States | accounting,law practice", never: [], asks: "Accounting firms and law firms in the US with 20 to 500 employees.",
  },
];

/** One of the ten, with a market given up in words no list of gw's holds. */
export const RESELLER = `${TEN[8]!.text} Canada was a push for us through 2024 and we have since handed it to a reseller.`;
/**
 * What a real model wrote for four of them from the stage's own prompt, on 2026-12-27. The last read RESELLER. The prompt
 * says that a list of one kind is one quote; `old` is what it wrote for two of them before that, and gw can't tell a list
 * in pieces from two groups.
 */
export const BY_A_MODEL: Array<{ of: number; clauses: Entry[]; old?: true }> = [
  { of: 1, clauses: [
    { quote: "Commercial HVAC", means: "target", about: ["industries"] },
    { quote: "construction contractors", means: "target", industries: ["Construction"] },
    { quote: "in the US", means: "target", countries: ["United States"] },
    { quote: "20-200 employees", means: "target", size: "20-200" },
    { quote: "No residential-only shops", means: "never", about: ["industries"] },
  ] },
  { of: 2, clauses: [
    { quote: "Mid-market manufacturers", means: "target", industries: ["Industrial Manufacturing"] },
    { quote: "(200-2,000 employees)", means: "target", size: "200-2,000" },
    { quote: "in the US and Canada", means: "target", countries: ["United States", "Canada"] },
    { quote: "Exclude government and non-profits", means: "never", industries: ["Government Administration", "Nonprofit Organization Management"] },
  ] },
  { of: 7, clauses: [
    { quote: "Logistics, Transportation", means: "target", industries: ["Logistics and Supply Chain", "Transportation"] },
    { quote: "50-1,000 employees", means: "target", size: "50-1,000" },
    { quote: "US, Canada", means: "target", countries: ["United States", "Canada"] },
    { quote: "Disqualifiers", means: "never" },
    { quote: "Freight brokers under 20 people", means: "never", about: ["industries", "size"] },
    { quote: "Current customers", means: "never" },
  ] },
  { of: 8, clauses: [
    { quote: "Construction companies", means: "target", industries: ["Construction"] },
    { quote: "with 51-500 employees", means: "target", size: "51-500" },
    { quote: "in the United States", means: "target", countries: ["United States"] },
    { quote: "general contractors", means: "target", about: ["industries"] },
    { quote: "specialty trades", means: "target", about: ["industries"] },
    { quote: "Canada was a push for us through 2024 and we have since handed it to a reseller", means: "never", countries: ["Canada"] },
  ] },
  { of: 2, old: true, clauses: [
    { quote: "Mid-market manufacturers", means: "target", industries: ["Industrial Manufacturing"] },
    { quote: "200-2,000 employees", means: "target", size: "200-2,000" },
    { quote: "in the US", means: "target", countries: ["United States"] },
    { quote: "Canada", means: "target", countries: ["Canada"] },
    { quote: "Exclude government", means: "never", industries: ["Government Administration"] },
    { quote: "non-profits", means: "never", industries: ["Nonprofit Organization Management"] },
  ] },
  { of: 7, old: true, clauses: [
    { quote: "Logistics", means: "target", industries: ["Logistics and Supply Chain"] },
    { quote: "Transportation", means: "target", industries: ["Transportation"] },
    { quote: "50-1,000 employees", means: "target", size: "50-1,000" },
    { quote: "US", means: "target", countries: ["United States"] },
    { quote: "Canada", means: "target", countries: ["Canada"] },
    { quote: "Disqualifiers", means: "never" },
    { quote: "Freight brokers under 20 people", means: "never", about: ["industries", "size"] },
    { quote: "Current customers", means: "never" },
  ] },
];
