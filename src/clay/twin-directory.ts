import { crmAccounts } from "./twin-crm.ts";
import { startedRecords, type TwinRecord } from "./twin-records.ts";
import { hostOf } from "./twin-world/hosts.ts";

/**
 * What simulated Clay's search and enrichment steps answer from: the companies and people the workspace holds, in its
 * Audiences, its CRM and Clay Search. Nothing is made up for a company none of them holds: it is not found, and a field
 * they don't hold is blank. The same inputs always give the same answer.
 *
 * Recorded: the three actions' inputs, the outputs of two of them, their limits, and that an action which found nothing
 * answers `result: null` (`workflows actions test --help`).
 * ASSUMED: that lookalikes share a seed's industry, and their order (country, then size); that a filter leaves out a
 * company whose value is blank; that countries and industries are spelled as the workspace spells them.
 */

/** Net-new records the twin's Clay Search returns, in a fixed order. */
export const SEARCH_RECORDS = {
  companies: [
    { clay_company_id: 9101, name: "Northwind Pay", domain: "northwindpay.example", industry: "Financial Services", size: "51-200 employees", country: "United States", location: "Austin, TX", type: "Privately Held", description: "Payments for clinics", linkedin_url: null, annual_revenue: null, total_funding_amount_range_usd: null },
    { clay_company_id: 9102, name: "Lumen Ledger", domain: "lumenledger.example", industry: "Financial Services", size: "11-50 employees", country: "United States", location: "Denver, CO", type: "Privately Held", description: "Bookkeeping automation", linkedin_url: null, annual_revenue: null, total_funding_amount_range_usd: null },
    { clay_company_id: 9103, name: "Fernwood Capital Tools", domain: "fernwood.example", industry: "Financial Services", size: "201-500 employees", country: "Canada", location: "Toronto, ON", type: "Privately Held", description: "Treasury software", linkedin_url: null, annual_revenue: null, total_funding_amount_range_usd: null },
  ],
  people: [
    { clay_profile_id: 7101, name: "Ada Park", first_name: "Ada", last_name: "Park", linkedin_url: null, location: { name: "Austin, TX", city: "Austin", state_or_province: "TX" }, matched_experiences: [{ company: "Northwind Pay", company_domain: "northwindpay.example", is_current: true, title: "VP Finance", location: null, start_date: null, end_date: null }] },
    { clay_profile_id: 7102, name: "Ravi Moss", first_name: "Ravi", last_name: "Moss", linkedin_url: null, location: { name: "Denver, CO", city: "Denver", state_or_province: "CO" }, matched_experiences: [{ company: "Lumen Ledger", company_domain: "lumenledger.example", is_current: true, title: "Controller", location: null, start_date: null, end_date: null }] },
  ],
};
/** How many people work at the companies Clay Search holds, inside the size it shows for each. */
const SEARCH_EMPLOYEES = new Map([[9101, 120], [9102, 34], [9103, 260]]);

type Inputs = Record<string, unknown>;
interface Company {
  /** Its Clay company ID: never an Audiences record id, which is another number in real Clay too. */
  clayId: number;
  name: string;
  domain: string | null;
  industry: string | null;
  country: string | null;
  employees: number | null;
}
interface Contact { id: number; first: string; last: string; title: string | null; country: string | null; email: string | null }

const lower = (v: unknown) => String(v ?? "").trim().toLowerCase();
const text = (v: unknown) => (typeof v === "string" && v.trim() ? v : null);
const siteOf = (v: unknown) => hostOf(String(v ?? ""))?.replace(/^www\./, "") ?? null;

/** Every company, once: of the records that share a domain, the first. */
function companies(): Company[] {
  const all: Company[] = [
    ...startedRecords().companies.map((r) => ({ clayId: 5_000_000 + r.id, name: String(r.fields.org_name), domain: text(r.fields.domain), industry: text(r.fields.industry), country: text(r.fields.country), employees: typeof r.fields.employees === "number" ? r.fields.employees : null })),
    ...SEARCH_RECORDS.companies.map((c) => ({ clayId: c.clay_company_id, name: c.name, domain: c.domain, industry: c.industry, country: c.country, employees: SEARCH_EMPLOYEES.get(c.clay_company_id)! })),
    // An account that is in the CRM alone.
    ...crmAccounts().flatMap((a, i) => (siteOf(a.Website) ? [{ clayId: 6_000_000 + i, name: String(a.Name), domain: siteOf(a.Website), industry: text(a.Industry), country: text(a.BillingCountry), employees: typeof a.NumberOfEmployees === "number" ? a.NumberOfEmployees : null }] : [])),
  ];
  const seen = new Set<string>();
  return all.filter((c) => !c.domain || (!seen.has(c.domain) && !!seen.add(c.domain)));
}

/** Who works at a company, each person once. */
function contacts(c: Company): Contact[] {
  if (!c.domain) return [];
  const own = startedRecords().people.filter((p: TwinRecord) => p.fields.company_domain === c.domain).map((p) => ({
    id: 5_000_000 + p.id, first: String(p.fields.first_name ?? ""), last: String(p.fields.last_name ?? ""), title: text(p.fields.job_title), country: text(p.fields.country), email: text(p.fields.email),
  }));
  const found = SEARCH_RECORDS.people.filter((p) => p.matched_experiences[0]!.company_domain === c.domain).map((p) => ({ id: p.clay_profile_id, first: p.first_name, last: p.last_name, title: p.matched_experiences[0]!.title, country: c.country, email: null }));
  const seen = new Set<string>();
  return [...own, ...found].filter((p) => !p.email || (!seen.has(p.email) && !!seen.add(p.email)));
}

/** ASSUMED: the profile links. Clay's are on linkedin.com; these are under .example, so that none can be a real page. */
const PROFILE = "https://www.linkedin.example";
const slug = (c: Company) => `simulated-${c.clayId}`;
const companyUrl = (c: Company) => `${PROFILE}/company/${slug(c)}`;
const personUrl = (p: Contact) => `${PROFILE}/in/simulated-${p.id}`;

/** The company an identifier names, read as Clay's own description says: by its type, or by how it looks. */
function named(identifier: unknown, type: unknown, all: readonly Company[]): Company | undefined {
  const it = lower(identifier);
  const kind = text(type) ?? (/linkedin\./.test(it) ? "company_linkedin_url" : /^\d+$/.test(it) ? "clay_company_id" : "company_domain");
  if (kind === "clay_company_id") return all.find((c) => String(c.clayId) === it);
  if (kind === "company_linkedin_url") return all.find((c) => it.replace(/\/+$/, "").endsWith(`/company/${slug(c)}`));
  const host = siteOf(it);
  return host ? all.find((c) => c.domain === host) : undefined;
}

/** The values of an input that takes several: a list, a list as JSON, or text with commas. */
function terms(v: unknown): string[] {
  if (Array.isArray(v)) return v.flatMap(terms);
  if (typeof v !== "string") return v === undefined || v === null ? [] : [String(v)];
  if (/^\s*\[/.test(v)) {
    try {
      return terms(JSON.parse(v));
    } catch {
      // Not JSON: plain text that starts with a bracket.
    }
  }
  return v.split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
}
const COUNTRY = new Map([["us", "united states"], ["usa", "united states"], ["united states of america", "united states"], ["uk", "united kingdom"], ["gb", "united kingdom"], ["great britain", "united kingdom"], ["ca", "canada"], ["de", "germany"], ["au", "australia"]]);
const country = (v: unknown) => {
  const it = lower(v).replace(/\./g, "").replace(/^the /, "");
  return COUNTRY.get(it) ?? it;
};
/** Every country a company or a person of the workspace is in. */
const countries = () => new Set([...companies(), ...startedRecords().people.map((p) => p.fields)].flatMap((x) => (x.country ? [country(x.country)] : [])));

/** The ranges of a size filter (`51-200`, `1,001-5,000 employees`, `10,001+`); undefined when it holds anything else. */
function bands(v: unknown): [number, number][] | undefined {
  const all = Array.isArray(v) ? v.join("; ") : String(v);
  const n = "(\\d{1,3}(?:,\\d{3})+|\\d+)";
  const found = [...all.matchAll(new RegExp(`${n}\\s*(?:(?:-|–|to)\\s*${n}(?![\\d+]|\\s*[-–])|\\+)`, "g"))];
  const rest = found.reduce((s, m) => s.replace(m[0], ""), all).replace(/employees|people|[\s,;"'[\]]/gi, "");
  const number = (s: string) => Number(s.replace(/,/g, ""));
  return found.length && !rest ? found.map((m) => [number(m[1]!), m[2] ? number(m[2]) : Infinity]) : undefined;
}
const SIZES = [[1, 10], [11, 50], [51, 200], [201, 500], [501, 1000], [1001, 5000], [5001, 10_000]] as const;
const sizeOf = (n: number | null) => {
  const band = n === null ? undefined : SIZES.find(([, to]) => n <= to);
  const show = (x: number) => x.toLocaleString("en-US");
  return n === null ? null : band ? `${show(band[0])}-${show(band[1])} employees` : "10,001+ employees";
};

/** Undefined: the workspace can't tell, so the filter is not applied. */
type Filter<T> = (value: unknown) => ((x: T) => boolean) | undefined;
const has = (value: string | null, wanted: string[]) => value !== null && wanted.some((w) => lower(value).includes(lower(w)));
const lives = (v: unknown) => {
  const wanted = new Set(terms(v).map(country));
  return (c: { country: string | null }) => c.country !== null && wanted.has(country(c.country));
};
/** A place that may be a city or a country. The workspace holds countries, and no cities. */
const place: Filter<{ country: string | null }> = (v) => {
  const held = countries();
  return terms(v).every((t) => held.has(country(t))) ? lives(v) : undefined;
};
const not = <T>(of: (x: T) => boolean) => (x: T) => !of(x);
const COMPANY_FILTERS: Record<string, Filter<Company>> = {
  country_names: lives,
  country_names_exclude: (v) => not(lives(v)),
  locations: place,
  industries: (v) => (c) => has(c.industry, terms(v)),
  industries_exclude: (v) => (c) => !has(c.industry, terms(v)),
  sizes: (v) => {
    const wanted = bands(v);
    return wanted && ((c) => c.employees !== null && wanted.some(([from, to]) => c.employees! >= from && c.employees! <= to));
  },
  minimum_member_count: (v) => (Number.isFinite(Number(v)) ? (c) => c.employees !== null && c.employees >= Number(v) : undefined),
  maximum_member_count: (v) => (Number.isFinite(Number(v)) ? (c) => c.employees !== null && c.employees <= Number(v) : undefined),
};
const PEOPLE_FILTERS: Record<string, Filter<Contact>> = {
  job_title_keywords: (v) => (p) => has(p.title, terms(v)),
  job_titles: (v) => (p) => has(p.title, terms(v)),
  job_title_exclude_keywords: (v) => (p) => !has(p.title, terms(v)),
  names: (v) => (p) => has(`${p.first} ${p.last}`, terms(v)),
  locations: place,
  location_countries_include: lives,
  location_countries_exclude: (v) => not(lives(v)),
};
/** Filters that take countries. One the workspace doesn't hold matches nothing, and may be a slip: the answer names it. */
const COUNTRIES = new Set(["country_names", "country_names_exclude", "location_countries_include", "location_countries_exclude"]);
/** Inputs that say how to search, and not what to leave out. */
const SETTINGS = new Set(["company_identifier", "company_identifier_type", "domain", "company_domain", "limit", "identifiers_only"]);
const unset = (v: unknown) => v === undefined || v === null || v === false || (typeof v === "string" && !v.trim()) || (Array.isArray(v) && !v.length);

function filtered<T>(all: readonly T[], filters: Record<string, Filter<T>>, inputs: Inputs): { kept: T[]; said: string[] } {
  const ignored: string[] = [];
  const said: string[] = [];
  const tests = Object.entries(inputs).filter(([k, v]) => !SETTINGS.has(k) && !unset(v)).flatMap(([k, v]) => {
    const test = Object.hasOwn(filters, k) ? filters[k]!(v) : undefined;
    if (!test) ignored.push(k);
    const held = COUNTRIES.has(k) ? countries() : undefined;
    const strange = held ? terms(v).filter((x) => !held.has(country(x))) : [];
    if (strange.length) said.push(`The workspace holds nothing in ${strange.map((x) => JSON.stringify(x)).join(", ")}, so that part of ${k} ${k.endsWith("_exclude") ? "leaves nothing out" : "finds nothing"}`);
    return test ? [test] : [];
  });
  return { kept: all.filter((x) => tests.every((t) => t(x))), said: [...(ignored.length ? [`Not applied, because the workspace holds nothing to judge ${ignored.join(", ")} by`] : []), ...said] };
}
/** The limit a search uses, and what is odd about the one it was given. ASSUMED: that Clay goes on with its own. */
function limitOf(v: unknown, usual: number, most: number): { limit: number; odd: string[] } {
  if (v === undefined || v === null || v === "") return { limit: usual, odd: [] };
  const n = Number(v);
  const sound = typeof v !== "boolean" && Number.isInteger(n) && n >= 1;
  const limit = sound ? Math.min(n, most) : usual;
  return { limit, odd: n === limit && sound ? [] : [`The limit ${JSON.stringify(v)} is ${sound ? `over the most this action returns, ${most}` : `not a whole number from 1 to ${most}`}, so simulated Clay used ${limit}; what real Clay does is not recorded`] };
}

export interface Found {
  /** Null when nothing was found, as a real action answers. */
  result: Record<string, unknown> | null;
  note: string;
  assumed: string;
}
/** Said on every answer, since a held company's name and size no longer say it by themselves. */
export const SIMULATED = "Simulated: Clay searched nothing. This comes from the simulated workspace's own invented records, and real Clay will answer with other companies and people";
const answer = (result: Found["result"], note: string, said: string[] = []): Found => {
  const more = said.map((x) => `. ${x}`).join("");
  return { result, note: `answered from this workspace's own records: ${note}${more}`, assumed: `${SIMULATED}${more}` };
};
const unknown = (what: unknown) => answer(null, `nothing found, since the workspace holds no company ${JSON.stringify(what ?? null)}`);

function lookalikes(inputs: Inputs, identifiers: unknown, most: number, usual: number): Found {
  const all = companies();
  const asked = terms(identifiers);
  const seeds = asked.map((id) => named(id, undefined, all));
  const known = [...new Set(seeds.filter((c) => c !== undefined))];
  if (!known.length) return unknown(identifiers);
  const { kept, said } = filtered(all, COMPANY_FILTERS, inputs);
  const { limit, odd } = limitOf(inputs.limit, usual, most);
  said.push(...odd);
  /** 0 to 100: half for the industry, the rest for the country and how near the size is. */
  const like = (c: Company) => Math.max(0, ...known.filter((s) => s.industry !== null && s.industry === c.industry).map((s) =>
    50 + (s.country !== null && s.country === c.country ? 20 : 0) + (s.employees && c.employees ? Math.round((30 * Math.min(s.employees, c.employees)) / Math.max(s.employees, c.employees)) : 0)));
  const found = kept.filter((c) => !known.includes(c)).map((c) => ({ c, similarity: like(c) })).filter((x) => x.similarity).sort((a, b) => b.similarity - a.similarity || a.c.clayId - b.c.clayId);
  const missing = asked.filter((_, i) => !seeds[i]);
  const without = missing.length ? `. It holds no company ${missing.map((m) => JSON.stringify(m)).join(", ")}` : "";
  if (!found.length) return answer(null, `nothing found${without}`, said);
  const shown = found.slice(0, limit);
  return answer({ companies: shown.map(({ c, similarity }) => ({ name: c.name, domain: c.domain, similarity })) }, `${shown.length} of ${found.length} companies in the same industry${without}`, said);
}

function people(c: Company | undefined, identifier: unknown, inputs: Inputs, most: number, usual: number, show: (p: Contact, c: Company) => Record<string, unknown>): Found {
  if (!c) return unknown(identifier);
  const { kept, said } = filtered(contacts(c), PEOPLE_FILTERS, inputs);
  const { limit, odd } = limitOf(inputs.limit, usual, most);
  said.push(...odd);
  const shown = kept.slice(0, limit);
  return shown.length ? answer({ people: shown.map((p) => show(p, c)) }, `${shown.length} of the ${kept.length} contacts at ${c.name} that match`, said) : answer(null, `nothing found: no contact at ${c.name} matches`, said);
}

const personOf = (p: Contact, c: Company) => {
  const name = `${p.first} ${p.last}`;
  return {
    name, first_name: p.first, last_name: p.last, url: personUrl(p), slug: `simulated-${p.id}`, title: p.title, org: c.name, country: p.country, location_name: p.country, structured_location: { country: p.country },
    latest_experience: { title: p.title, company: c.name, company_domain: c.domain, is_current: true },
  };
};

/** The answer of a search or enrichment action; undefined for every other action. */
export function directoryAnswer(actionKey: string, inputs: Inputs): Found | undefined {
  const { company_identifier: id, company_identifier_type: type } = inputs;
  switch (actionKey) {
    case "find-company-lookalikes-v2": {
      const found = lookalikes(inputs, id, 50, 10);
      // Clay declares no output for this action: the names are what the simulator has always given, and no more.
      return found.result ? { ...found, result: { companies: (found.result.companies as { name: string; domain: string | null }[]).map(({ name, domain }) => ({ name, domain })) } } : found;
    }
    case "find-similar-companies": return lookalikes(inputs, inputs.domain, 50, 25);
    case "cpj-enrich-company-v2": {
      const c = named(id, type, companies());
      if (!c) return unknown(id);
      return answer({
        clay_company_id: String(c.clayId), url: companyUrl(c), name: c.name, size: sizeOf(c.employees), slug: slug(c), type: null, domain: c.domain, org_id: null, country: c.country, founded: null, website: c.domain && `https://www.${c.domain}`,
        industry: c.industry, locality: null, logo_url: null, locations: [], company_id: null, description: null, last_refresh: null, employee_count: c.employees, follower_count: null, annual_revenue: null,
      }, c.name);
    }
    case "enrich-company": {
      const c = named(inputs.domain, "company_domain", companies());
      return c ? answer({ name: c.name, employee_count: c.employees, country: c.country, industry: c.industry, linkedin_company_id: slug(c) }, c.name) : unknown(inputs.domain);
    }
    case "cpj-find-lists-of-people-v2": {
      const c = named(id, type, companies());
      const brief = inputs.identifiers_only === true || inputs.identifiers_only === "true";
      const found = people(c, id, inputs, brief ? 500 : 10, 10, (p, of) => (brief ? { name: `${p.first} ${p.last}`, title: p.title, url: personUrl(p) } : personOf(p, of)));
      return found.result ? { ...found, result: { clay_company_id: String(c!.clayId), ...found.result, peopleCount: (found.result.people as unknown[]).length } } : found;
    }
    case "find-people": return people(named(inputs.company_domain, "company_domain", companies()), inputs.company_domain, inputs, 25, 10, (p) => ({ full_name: `${p.first} ${p.last}`, title: p.title, linkedin_url: personUrl(p) }));
  }
  return undefined;
}
