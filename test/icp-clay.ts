/**
 * A fake `clay` with a made-up CRM behind it, for the customer-profile checks (ORCHID-745). It answers the reads
 * src/core/icp.ts makes, by evaluating the query or the filter it is sent over the scenario's records, so a wrong query
 * gives a wrong count. ASSUMED, as in icp.ts: the spelling of `relatedRecords` and of the deals' own fields.
 */
import { appendFileSync, chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import known from "../src/clay/commands.json" with { type: "json" };

type Row = Record<string, string | number | boolean | null>;
interface Crm {
  companies: Row[];
  /** `companyId` null: linked to no company. `close_date` is days from today. */
  deals: Row[];
}

export interface Scenario {
  name: keyof typeof SCENARIOS | "made";
  /** The companies of a "made" scenario. */
  groups?: Group[];
  /** Queries Clay refuses, as a pattern. */
  refuses?: string;
  /** Company records past this id can't be read. */
  unreadPast?: number;
  /** The deals have no amount. */
  noAmount?: true;
  /** The ideal customer profile in Clay's business context. */
  context?: string;
  /** That context can't be read. */
  noContext?: true;
  /** Clay's filter count disagrees with its query count. */
  filterReadsWrong?: true;
  /** Pages of ids past this many can't be read. */
  idsFailPast?: number;
  /** The list of ids leaves this many out, while the count has them. */
  idsShort?: number;
  /** Every page after the first is the first again. */
  idsRepeat?: true;
  /** A page after this many ids answers without a list. */
  idsNoList?: number;
  /** The first records read is refused with a rate limit. */
  rateLimited?: true;
  /** Every audiences call is refused, as on a plan without them. */
  noAudiences?: true;
  /** `records get` says nothing about related records, as older servers do. */
  noRelated?: true;
}

const INDUSTRIES = ["Field Services", "Construction", "Hospital and Health Care"];
/** `won`, `lost` and `open` companies of one kind. Without `days`, their deals all closed 30 days ago; `type` null is a blank one. */
export interface Group {
  size: number | string | null;
  country?: string | null;
  industry?: string | null;
  won: number;
  lost: number;
  open?: number;
  days?: number[];
  type?: string | null;
  amount?: number | null;
}
function crm(groups: Group[], type: string | null = "New Business"): Crm {
  const out: Crm = { companies: [], deals: [] };
  for (const g of groups) {
    const days = g.days ?? [30];
    for (let i = 0; i < g.won + g.lost + (g.open ?? 0); i++) {
      const id = out.companies.length + 1;
      const closed = i < g.won + g.lost;
      out.companies.push({ id, org_name: `Company ${id}`, domain: `company${id}.example`, phone: "+1 555 0100", employees: g.size, country: g.country === undefined ? "United States" : g.country, industry: g.industry === undefined ? INDUSTRIES[0]! : g.industry });
      out.deals.push({ id: 10_000 + id, companyId: id, is_closed: closed, is_won: i < g.won, close_date: -days[i % days.length]!, opportunity_type: g.type === undefined ? type : g.type, amount: g.amount === undefined ? 1000 : g.amount });
    }
  }
  return out;
}
const deal = (c: Crm, companyId: number | null, over: Row) => c.deals.push({ id: 90_000 + c.deals.length, companyId, is_closed: true, is_won: true, close_date: -30, opportunity_type: "New Business", ...over });

export const SCENARIOS = {
  /** Stated 200–2,000: 46 of 100 wins are inside, and the smaller companies win as often. */
  smaller: () => crm([{ size: 120, won: 44, lost: 90 }, { size: 400, won: 30, lost: 60 }, { size: 900, won: 16, lost: 30 }, { size: 3000, won: 10, lost: 20 }]),
  /** The same wins, but smaller companies lose nine times in ten. */
  poorOutside: () => crm([{ size: 120, won: 54, lost: 900 }, { size: 400, won: 30, lost: 30 }, { size: 900, won: 16, lost: 14 }]),
  agrees: () => crm([{ size: 120, won: 5, lost: 9 }, { size: 400, won: 60, lost: 80 }, { size: 900, won: 35, lost: 40 }]),
  /** All its wins are outside, and there are nine of them. */
  few: () => crm([{ size: 40, won: 9, lost: 3 }, { size: 400, won: 0, lost: 2 }]),
  /** Blanks, a zero, duplicates, unlinked deals, renewals and old deals, around 40 plain wins. */
  messy: () => {
    const c = crm([{ size: 300, won: 40, lost: 20 }, { size: null, won: 5, lost: 1 }, { size: 0, won: 2, lost: 0 }, { size: 300, country: null, won: 3, lost: 0 }]);
    // Company 1 again under another record, with no size: one company, still won. And a lost one whose duplicate won.
    c.companies.push({ id: 501, domain: "https://www.company1.example/", employees: null, country: "USA", industry: "field services" });
    deal(c, 501, {});
    c.companies.push({ id: 502, domain: "company60.example", employees: 300, country: "US", industry: "Field Services" });
    deal(c, 502, {});
    // Small companies that only renewed: they would sink the stated profile if they counted.
    for (let id = 601; id <= 650; id++) {
      c.companies.push({ id, domain: `renewed${id}.example`, employees: 20, country: "United States", industry: "Field Services" });
      deal(c, id, { opportunity_type: "Renewal" });
    }
    deal(c, 1, { is_won: false }); // lost once, won since: won
    for (let i = 0; i < 7; i++) deal(c, null, {});
    for (let i = 0; i < 3; i++) deal(c, null, { opportunity_type: "Renewal" }); // no new business, so never among those
    c.companies.push({ id: 701, domain: "old.example", employees: 20, country: "United States", industry: "Field Services" });
    deal(c, 701, { close_date: -400 });
    c.companies.push({ id: 702, domain: "open.example", employees: 20, country: "United States", industry: "Field Services" });
    deal(c, 702, { is_closed: false, is_won: false });
    return c;
  },
  /** Deal types only the client can read. */
  opaqueTypes: () => {
    const c = crm([{ size: 120, won: 54, lost: 60 }, { size: 400, won: 46, lost: 50 }], "0125g000000AbCd");
    for (const d of c.deals.slice(0, 40)) d.opportunity_type = "0125g000000WxYz";
    return c;
  },
  /** Sizes as text bands, one of which crosses the stated edge. */
  bands: () => crm([{ size: "51-200 employees", won: 50, lost: 50 }, { size: "201-500", won: 30, lost: 30 }, { size: "1,001-5,000", won: 20, lost: 20 }]),
  /** Wins outside the stated countries: two spellings of one, one named by an exclusion, and a one-off. */
  countries: () => crm([{ size: 400, country: "US", won: 20, lost: 20 }, { size: 400, country: "United States", won: 20, lost: 20 }, { size: 400, country: "Germany", won: 25, lost: 25 }, { size: 400, country: "DE", won: 5, lost: 5 }, { size: 400, country: "France", won: 28, lost: 10 }, { size: 400, country: "Spain", won: 2, lost: 2 }]),
  /** 50,000 closed deals of 30,000 companies; the oldest ids are the large ones, so the first page is not the picture. */
  huge: () => {
    const c: Crm = { companies: [], deals: [] };
    for (let id = 1; id <= 30_000; id++) c.companies.push({ id, domain: `h${id}.example`, employees: id <= 12_000 ? 800 : 100, country: "United States", industry: INDUSTRIES[id % 3]! });
    for (let i = 0; i < 50_000; i++) c.deals.push({ id: 100_000 + i, companyId: (i % 30_000) + 1, is_closed: true, is_won: i % 5 === 0, close_date: -((i % 360) + 1), opportunity_type: "New Business" });
    return c;
  },
};

/** The part of Clay's query language icp.ts writes, evaluated: comparisons, in, is_null, and/or, today() - interval N day. */
function where(text: string): (r: Row) => boolean {
  const strings: string[] = [];
  const js = text
    .replace(/"(?:[^"\\]|\\.)*"/g, (s) => `§${strings.push(s) - 1}§`)
    .replace(/today\(\) - interval (\d+) day/g, "-$1")
    .replace(/(\w+) in \(([^)]*)\)/g, "[$2].includes(r.$1)")
    .replace(/(\w+) is_null/g, "(r.$1 ?? null) === null")
    .replace(/(?<![.\w§])(?!true\b|false\b|and\b|or\b|null\b)([a-z_]\w*) (>=|<=|<|>|=) /g, (_, f: string, op: string) => `(r.${f} ?? NaN) ${op === "=" ? "===" : op} `)
    .replace(/ and /g, " && ")
    .replace(/ or /g, " || ")
    .replace(/§(\d+)§/g, (_, i: string) => strings[Number(i)]!);
  return new Function("r", `return ${js}`) as (r: Row) => boolean;
}

function matches(node: { type: string; combinationMode?: string; items?: never[]; key?: string; operator?: string; value?: never }, r: Row): boolean {
  if (node.type === "GroupOp") return node.combinationMode === "Or" ? node.items!.some((i) => matches(i, r)) : node.items!.every((i) => matches(i, r));
  const v = r[node.key!] ?? null;
  if (node.operator === "Equal") return v === node.value;
  if (v === null) return false;
  if (node.operator === "GreaterThanOrEqual") return Number(v) >= node.value!;
  if (node.operator === "LessThanOrEqual") return Number(v) <= node.value!;
  throw new Error(`the fake doesn't model ${node.operator}`);
}

const FIELDS = {
  companies: [["org_name", "Name", "text", 100], ["domain", "Domain", "url", 100], ["employees", "Employee Count", "number", 90], ["audf_old_size", "Company Size", "text", 3], ["country", "Country", "text", 95], ["industry", "Industry", "text", 95]],
  deals: [["stage", "Stage", "text"], ["opportunity_type", "Opportunity Type", "text"], ["close_date", "Close Date", "date"], ["is_closed", "Is Closed", "boolean"], ["is_won", "Is Won", "boolean"], ["amount", "Amount", "number"]],
} as const;

/** One call of the fake, run by the script `fakeCrm` writes. */
export function answer(argv: string[], s: Scenario, log: string): void {
  if (argv[0] === "--version") return console.log(known.version);
  appendFileSync(log, `${argv.join(" ")}\n`);
  const flag = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const ok = (body: unknown) => console.log(JSON.stringify(body));
  const fail = (code: number, name: string, message: string, details = {}) => {
    console.error(JSON.stringify({ error: { code: name, message, details } }));
    process.exit(code);
  };
  const command = argv.filter((a, i) => !a.startsWith("--") && !argv[i - 1]?.startsWith("--")).join(" ");
  if (command === "whoami") return ok({ workspace: { id: "ws_demo", name: "Acme" } });
  if (command === "knowledge-hub business-context get" && s.noContext) return fail(5, "server_error", "boom");
  if (command === "knowledge-hub business-context get") return ok({ sections: s.context ? [{ id: "ideal-customer-profile", body: s.context }] : [] });
  if (s.noAudiences) return fail(3, "auth_forbidden", "Audiences is not enabled for this workspace");
  const data = s.name === "made" ? crm(s.groups!) : SCENARIOS[s.name]();
  const entity = flag("--entity-type") as "companies" | "deals" | undefined;
  if (command === "audiences fields list") {
    const text = data.companies.some((c) => typeof c.employees === "string");
    return ok({ data: FIELDS[entity!].filter(([id]) => !(s.noAmount && id === "amount")).map(([id, name, dataType, fill]) => ({ id, name, dataType: text && id === "employees" ? "text" : dataType, fillRate: fill === undefined ? undefined : { percentage: fill } })) });
  }
  if (command.startsWith("audiences fields list-values")) {
    const counts = new Map<unknown, number>();
    for (const r of data[entity!]) counts.set(r[argv[3]!] ?? null, (counts.get(r[argv[3]!] ?? null) ?? 0) + 1);
    return ok({ data: [...counts].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count), truncated: false });
  }
  if (command === "audiences records get") {
    if (s.rateLimited && !existsSync(`${log}.limited`)) {
      writeFileSync(`${log}.limited`, "");
      return fail(4, "rate_limited", "Slow down", { retryAfter: 0 });
    }
    const ids = new Set(flag("--ids")!.split(",").map(Number));
    if (s.unreadPast && entity === "companies" && [...ids][0]! > s.unreadPast) return fail(5, "server_error", "boom");
    if (ids.size > 100) return fail(2, "validation_error", "--ids accepts at most 100 ids");
    return ok({
      data: data[entity!].filter((r) => ids.has(Number(r.id))).map(({ id, companyId, ...fields }) => ({
        recordId: id, fields, ...(s.noRelated ? {} : { relatedRecords: { items: companyId ? [{ relationship: "company", entityType: "companies", recordId: companyId }] : [], hasMore: false } }),
      })),
    });
  }
  const query = flag("--query");
  if (query && s.refuses && new RegExp(s.refuses).test(query)) return fail(2, "validation_error", "Clay refused this query");
  let rows: Row[];
  if (query) {
    const [, root, condition] = /^(?:count|select) from (\w+) where (.*)$/.exec(query)!;
    // A company's own conditions, if any, come before the deal it has to have.
    const [, own, exists] = /^(?:(.*) and )?opportunities\.exists\((.*)\)$/.exec(condition!) ?? [];
    if (exists) {
      const companies = new Set(data.deals.filter(where(exists)).map((d) => d.companyId));
      rows = data.companies.filter((c) => companies.has(c.id!) && (!own || where(own)(c)));
    } else rows = (root === "companies" ? data.companies : data.deals).filter(where(condition!));
  } else rows = data.companies.filter((c) => matches(JSON.parse(flag("--filter")!), c));
  if (command === "audiences records search-count") return ok({ count: rows.length + (s.filterReadsWrong && !query ? 5 : 0) });
  if (command === "audiences records search-ids") {
    const size = Number(flag("--limit") ?? 50);
    if (size > 10_000) return fail(2, "validation_error", "--limit must be less than or equal to 10000");
    if (s.idsFailPast !== undefined && Number(flag("--cursor") ?? 0) >= s.idsFailPast) return fail(5, "server_error", "boom");
    if (s.idsNoList !== undefined && Number(flag("--cursor") ?? 0) >= s.idsNoList) return ok({});
    if (s.idsShort) rows = rows.slice(0, -s.idsShort);
    const at = s.idsRepeat ? 0 : Number(flag("--cursor") ?? 0);
    return ok({ data: rows.slice(at, at + size).map((r) => r.id), ...(at + size < rows.length ? { cursor: String(at + size) } : {}) });
  }
  fail(2, "validation_error", `the fake doesn't model ${command}`);
}

/** Writes the fake into `root` and returns its path (for GW_CLAY_BIN) and the file that logs its calls. */
export function fakeCrm(root: string, s: Scenario): { bin: string; log: string } {
  const bin = join(root, `fake-crm-${s.name}`);
  const log = `${bin}.txt`;
  writeFileSync(log, "");
  writeFileSync(bin, `#!${process.execPath}\nimport { answer } from ${JSON.stringify(import.meta.path)};\nanswer(process.argv.slice(2), ${JSON.stringify(s)}, ${JSON.stringify(log)});\n`);
  chmodSync(bin, 0o755);
  return { bin, log };
}
