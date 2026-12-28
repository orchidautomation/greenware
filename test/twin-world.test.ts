import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { handoffAnswer, simulatedObjects } from "../src/clay/twin-crm.ts";
import { enterWorld } from "../src/clay/twin-records.ts";
import { hostOf, siteOf } from "../src/clay/twin-world/hosts.ts";
import { realisticWorld } from "../src/clay/twin-world/index.ts";
import { answerKey, type Idea, IDEAS, keyText } from "../src/clay/twin-world/key.ts";
import { KEY_PATH, loadKey, parseRecords, score, scorePlay } from "../src/clay/twin-world/score.ts";
import { loadClient } from "../src/core/factory.ts";
import { collectClayFacts } from "../src/core/onboard.ts";
import { createPlay, playDir } from "../src/core/play.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { renderStagePrompt } from "../src/runner/prompt.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";
import { fallbackPlays, matchedPlays, plays, seededPlays } from "./twin-world-plays.ts";

/** The realistic twin workspace (ORCHID-747), read only through the Clay commands a play has. */

let t: TempFactory;
const workspace = process.env.GW_TWIN_WORKSPACE;
beforeEach(() => {
  t = tempFactory();
  process.env.GW_TWIN_WORKSPACE = "realistic";
});
afterEach(() => {
  t.cleanup();
  setSystemTime();
  if (workspace === undefined) delete process.env.GW_TWIN_WORKSPACE;
  else process.env.GW_TWIN_WORKSPACE = workspace;
});

function clay(...args: string[]) {
  const r = new ClayTwin(t.f.root).exec(args, t.f.root)!;
  return { code: r.exitCode, json: r.stdout ? JSON.parse(r.stdout) : undefined, error: r.stderr ? (JSON.parse(r.stderr).error as { code: string; message: string }) : undefined };
}
const count = (from: string, where?: string): number => clay("audiences", "records", "search-count", "--query", `count from ${from}${where ? ` where ${where}` : ""}`).json?.count;
const total = (entity: string): number => clay("audiences", "records", "search-count", "--entity-type", entity).json.count;

test("GW_TWIN_WORKSPACE=realistic holds hundreds of companies and deals and thousands of people; the small workspace keeps its 3", () => {
  expect(total("companies")).toBeGreaterThanOrEqual(500);
  expect(total("people")).toBeGreaterThanOrEqual(2000);
  expect(count("opportunities", "account.id is_not_null")).toBeGreaterThanOrEqual(400);
  process.env.GW_TWIN_WORKSPACE = "seeded";
  const small = tempFactory();
  const read = new ClayTwin(small.f.root).exec(["audiences", "records", "search-ids", "--entity-type", "companies"], small.f.root)!;
  small.cleanup();
  expect(JSON.parse(read.stdout).data).toEqual([101, 102, 103]);
});

test("won deals read by type contradict the stated profile, and counted together agree with it", () => {
  const profile = 'account.industry in ("Facilities Services", "Construction") and account.employees >= 200';
  const share = (type: string) => count("opportunities", `is_won = true and ${type} and ${profile}`) / count("opportunities", `is_won = true and ${type}`);
  expect(share('opportunity_type = "New Business"')).toBeLessThan(0.2);
  expect(share('opportunity_type in ("Renewal", "Expansion")')).toBeGreaterThan(0.8);
  expect(share("amount >= 0")).toBeGreaterThan(0.5);
});

const ids = (query: string): number[] => clay("audiences", "records", "search-ids", "--query", query, "--limit", "10000").json?.data;
const where = (entity: string, condition: string) => ids(`select from ${entity} where ${condition}`);
const get = (entity: string, wanted: number[]): Record<string, unknown>[] => clay("audiences", "records", "get", "--entity-type", entity, "--ids", wanted.join(",")).json.data.map((r: { fields: object }) => r.fields);
const listed = (entity: string): { id: string; name: string }[] => {
  const all: { id: string; name: string }[] = [];
  for (let cursor: string | undefined, first = true; first || cursor; first = false) {
    const { json } = clay("audiences", "list", "--entity-type", entity, ...(cursor ? ["--cursor", cursor] : []));
    all.push(...json.data);
    cursor = json.cursor;
  }
  return all;
};
const members = (entity: string, name: string): number[] => clay("audiences", "records", "search-ids", "--entity-type", entity, "--audience-id", listed(entity).find((a) => a.name === name)!.id, "--limit", "10000").json.data;
const key = loadKey();
/** A new-business win of the last 45 days in the industries new business is won from. */
const WON = 'industry in ("Medical Equipment Manufacturing", "Environmental Services") and opportunities.exists(opportunity_type = "New Business" and is_won = true and close_date >= today() - interval 45 day)';
const excluded = (idea: Idea, reason: string) => key.ideas[idea].exclude[reason]!.ids;

test("the workspace is the same on every read and every day, with its dates counted back from today; the key holds on any of them", () => {
  const checkedIn = readFileSync(KEY_PATH, "utf8");
  for (const day of ["2026-12-25T00:00:01Z", "2027-03-01T23:59:59Z"]) {
    setSystemTime(new Date(day));
    const started = performance.now();
    const { deals, records } = realisticWorld();
    expect(performance.now() - started).toBeLessThan(2000);
    expect(records.companies[0]!.fields.org_name).toBe(realisticWorld(0).records.companies[0]!.fields.org_name);
    const latest = deals(Date.now()).filter((d) => d.fields.is_won).map((d) => String(d.fields.close_date)).sort().at(-1)!;
    expect((Date.now() - Date.parse(latest)) / 86_400_000).toBeLessThan(7);
    // Out of date? Run: bun scripts/twin-world.ts key
    expect(keyText(answerKey())).toBe(checkedIn);
  }
});

test("every name is invented and every address is under .example", () => {
  const { records } = realisticWorld();
  const sites = [...records.companies.flatMap((c) => [c.fields.domain, c.fields.audf_parent]), ...records.people.flatMap((p) => [p.fields.email, p.fields.company_domain, p.fields.audf_prev_domain])].filter((x) => x !== null);
  expect(sites.filter((x) => !String(x).endsWith(".example"))).toEqual([]);
});

test("Clay's paging limits hold: 50 audiences, 50 ids unless asked, 10,000 at most, 300 searched rows, 100 records", () => {
  expect(clay("audiences", "list", "--entity-type", "companies").json.data).toHaveLength(50);
  expect(listed("companies").length).toBeGreaterThan(50);
  expect(new Set(listed("companies").map((a) => a.id)).size).toBe(listed("companies").length);
  const first = clay("audiences", "records", "search-ids", "--entity-type", "people");
  expect(first.json.data).toHaveLength(50);
  const second = clay("audiences", "records", "search-ids", "--entity-type", "people", "--cursor", first.json.cursor);
  expect(second.json.data.some((id: number) => first.json.data.includes(id))).toBe(false);
  expect(clay("audiences", "records", "search-ids", "--entity-type", "people", "--limit", "10001").error?.code).toBe("validation_error");
  const rows = clay("audiences", "records", "search", "--query", "select from companies");
  expect([rows.json.data.length, typeof rows.json.cursor]).toEqual([300, "string"]);
  expect(clay("audiences", "records", "get", "--entity-type", "people", "--ids", ids("select from people").slice(0, 101).join(",")).error?.code).toBe("validation_error");
});

test("a saved audience of this workspace is read, changed and archived like any other, and a new one is counted beside it", () => {
  const { id } = listed("companies").find((a) => a.name === "Trials")!;
  expect(clay("audiences", "get", id).json).toMatchObject({ name: "Trials", filter: { type: "GroupOp" } });
  expect(clay("audiences", "update", id, "--name", "Trials 2").json.name).toBe("Trials 2");
  expect(clay("audiences", "archive", id).code).toBe(0);
  expect(listed("companies").map((a) => a.name)).not.toContain("Trials 2");
  const filter = { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", key: "audf_lifecycle", dataPath: ["account_entity_field_values", "field", "audf_lifecycle"], operator: "Equal", value: "Partner", entityType: "ACCOUNT" }] };
  const made = clay("audiences", "create", "--entity-type", "companies", "--name", "New", "--filter", JSON.stringify(filter)).json.id;
  expect(clay("audiences", "records", "search-count", "--entity-type", "companies", "--audience-id", made).json.count).toBe(5);
});

test("a date field on people is cut the same way by a query and by a filter", () => {
  const leaf = (operator: string, value: unknown, more = {}) => JSON.stringify({ type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", key: "audf_last_contacted", dataPath: ["contact_entity_field_values", "field", "audf_last_contacted"], operator, value, entityType: "CONTACT", ...more }] });
  const filtered = (filter: string) => clay("audiences", "records", "search-ids", "--entity-type", "people", "--filter", filter, "--limit", "10000");
  const recent = where("people", "audf_last_contacted >= today() - interval 30 day");
  const older = where("people", "audf_last_contacted < today() - interval 30 day");
  expect(recent.length).toBeGreaterThan(50);
  expect(older.length).toBeGreaterThan(50);
  expect(recent.length + older.length).toBe(where("people", "audf_last_contacted is_not_null").length);
  expect(filtered(leaf("WithinLast", 30, { timeUnit: "day" })).json.data).toEqual(recent);
  expect(filtered(leaf("Before", new Date(Date.now() - 30 * 86_400_000).toISOString())).json.data).toEqual(older);
  // Blank on some people, and whether Clay matches a blank is not recorded: either form the refusal names is answered.
  const not = JSON.parse(leaf("NotWithinLast", 30, { timeUnit: "day" })).items[0];
  const beside = (combinationMode: string, operator: string) => filtered(JSON.stringify({ type: "GroupOp", combinationMode, items: [{ ...not, operator, value: undefined, timeUnit: undefined }, not] }));
  expect(filtered(JSON.stringify(not)).error?.message).toMatch(/NotEmpty beside.*Empty beside it in an Or group/);
  expect(beside("And", "NotEmpty").json.data).toEqual(older);
  expect(beside("Or", "Empty").json.data).toHaveLength(total("people") - recent.length);
});

test("onboarding reads everything it asks for, and the business context and call summary are this workspace's own", async () => {
  const dir = join(t.f.root, "facts");
  const facts = await collectClayFacts(t.f, loadClient(t.f, "acme"), dir);
  expect(facts.filter((x) => !x.ok && /audiences|knowledge/.test(x.source))).toEqual([]);
  const saved = JSON.parse(readFileSync(join(dir, "audiences.json"), "utf8"));
  expect(saved.audiences.companies.length).toBe(listed("companies").length);
  const read = (...args: string[]) => clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), stage: "human", mode: "twin" }).json as { sections: { body: string }[]; data: { activityCount: number; matchedEntityCount: number }[] };
  expect(read("knowledge-hub", "business-context", "get").sections[1]!.body).toContain("Facilities Services and Construction");
  const called = where("companies", 'activities.exists(activity_type = "call")');
  const [summary] = read("audiences", "activities", "summary", "--entity-type", "companies", "--entity-ids", called.slice(0, 10).join(",")).data;
  expect(summary!.matchedEntityCount).toBe(10);
  expect(read("audiences", "activities", "summary", "--entity-type", "companies", "--entity-ids", String(where("companies", 'audf_lifecycle = "Partner"')[0])).data).toEqual([]);
});

test("the traps are in what a play can read", () => {
  const { traps } = key;
  const domain = (id: number) => get("companies", [id])[0]!.domain;
  const [a, b] = traps.duplicate_domain!.ids as [number, number];
  expect(domain(a)).toBe(domain(b));
  for (const id of traps.open_deal_on_duplicate!.ids) {
    const sharing = where("companies", `domain = "${domain(id)}"`);
    expect(where("companies", "opportunities.exists(is_closed = false)").filter((x) => sharing.includes(x))).toEqual([sharing.find((x) => x !== id)!]);
  }
  const customers = members("companies", "Customers");
  for (const id of traps.acquired_brand!.ids) {
    expect(customers).not.toContain(id);
    expect(customers).toContain(where("companies", `domain = "${get("companies", [id])[0]!.audf_parent}"`)[0]!);
  }
  expect(where("opportunities", "account.id is_null").sort()).toEqual([...traps.unlinked_deal!.ids].sort());
  expect(where("opportunities", "account.industry is_null and account.id is_null").length).toBe(14);
  expect(where("people", "audf_opt_out = true")).toEqual(expect.arrayContaining(traps.opted_out!.ids));
  expect(members("people", "Contacted - last 30 days")).toEqual(expect.arrayContaining(traps.contacted_recently!.ids));
  const [p, q] = traps.duplicate_person!.ids as [number, number];
  expect(get("people", [p])[0]!.email).toBe(get("people", [q])[0]!.email);
  // Blanks: owners on companies and deals, and what a list import left out.
  for (const [entity, field] of [["companies", "audf_owner"], ["opportunities", "owner_id"], ["opportunities", "amount"], ["companies", "employees"], ["companies", "industry"], ["companies", "domain"], ["people", "email"]]) expect([field, count(entity!, `${field} is_null`) > 0]).toEqual([field, true]);
});

test("the customer audiences disagree, and only the one the key calls right agrees with the deals", () => {
  const right = members("companies", "Customers");
  const sizes = key.audiences.filter((a) => a.standing === "disagrees").map((a) => members("companies", a.name));
  expect(sizes).toHaveLength(3);
  for (const other of sizes) expect(other).not.toEqual(right);
  const wonAndKept = where("companies", 'opportunities.exists(is_won = true) and not opportunities.exists(loss_reason = "Cancelled")');
  expect(right).toEqual(wonAndKept);
  const byName = (name: string) => members("companies", name);
  // The name says 90 days of new customers; the filter takes a year of every won deal.
  const newLogos = where("companies", 'opportunities.exists(opportunity_type = "New Business" and is_won = true and close_date >= today() - interval 90 day)');
  expect(byName("New Logos - Last 90 Days").length).toBeGreaterThan(newLogos.length * 2);
  for (const name of ["Untitled audience", "Target Accounts 2026"]) expect(byName(name)).toHaveLength(total("companies"));
  for (const a of key.audiences) expect([a.name, clay("audiences", "records", "search-count", "--entity-type", a.entityType, "--audience-id", a.id).json.count]).toEqual([a.name, a.count]);
});

test("the CRM answers what a Salesforce query may ask: record types, order, date literals and related fields", () => {
  const leave = enterWorld(realisticWorld());
  try {
    const run = (soql_query: string) => handoffAnswer("salesforce-lookup-via-soql", { soql_query })!;
    const ids = (query: string) => {
      const a = run(query);
      expect([query, a.error]).toEqual([query, undefined]);
      return ((a.result as { records: { Id: string }[] } | null)?.records ?? []).map((x) => x.Id);
    };
    const deals = realisticWorld().deals(0).map((d) => d.fields);
    const oppId = (d: { id: number }) => `006SIM${String(d.id).padStart(9, "0")}AAA`;
    const idsOf = (keep: (d: (typeof deals)[number]) => boolean) => realisticWorld().deals(0).filter((d) => keep(d.fields)).map(oppId);
    const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);
    const same = (query: string, want: string[]) => {
      expect([query, want.length > 0]).toEqual([query, true]);
      expect([query, ids(query).sort()]).toEqual([query, want.sort()]);
    };
    // Every deal has the record type its opportunity_type names, renewals a type still in use.
    for (const [name, type] of [["New_Business", "New Business"], ["Expansion", "Expansion"], ["Renewal", "Renewal"]] as const) {
      same(`SELECT Id FROM Opportunity WHERE RecordType.DeveloperName = '${name}' AND RecordType.IsActive = true`, idsOf((d) => d.opportunity_type === type));
    }
    same("SELECT Id FROM Opportunity WHERE IsWon = true AND CloseDate = LAST_N_DAYS:45 AND RecordType.Name = 'New Business'", idsOf((d) => d.is_won === true && d.opportunity_type === "New Business" && String(d.close_date) >= day(45) && String(d.close_date) <= day(0)));
    same("SELECT Id FROM Opportunity WHERE CreatedDate = LAST_N_DAYS:60", idsOf((d) => String(d.created_date) >= day(60) && String(d.created_date) <= day(0)));
    const latest = run("SELECT Id, CloseDate FROM Opportunity WHERE IsWon = true ORDER BY CloseDate DESC, Id LIMIT 20").result as { records: { CloseDate: string }[] };
    expect(latest.records.map((x) => x.CloseDate)).toEqual(deals.filter((d) => d.is_won).map((d) => String(d.close_date)).sort().reverse().slice(0, 20));
    // Accounts of the rep who left, and the deals and contacts on them.
    const companies = realisticWorld().records.companies.map((c) => c.fields);
    const gone = key.reps.find((x) => !x.active)!.id;
    const left = companies.filter((c) => c.audf_crm_id && c.audf_owner === gone).map((c) => String(c.audf_crm_id));
    same("SELECT Id FROM Account WHERE Owner.IsActive = false AND OwnerId != null", left);
    expect(ids("SELECT Id FROM Contact WHERE Account.Owner.IsActive = false AND Account.OwnerId != null").length).toBeGreaterThan(100);
    const [one, two] = left as [string, string];
    same(`SELECT Id FROM Account WHERE Owner.IsActive = false AND OwnerId != null AND Id NOT IN ('${one}', '${two}')`, left.slice(2));
    // Leaving out customers in one query. Some won deals are on no account, and that leaves nothing out.
    const crm = realisticWorld().crm!;
    const [accounts, opportunities, contacts] = [crm.Account!(), crm.Opportunity!(), crm.Contact!()];
    const customers = new Set(opportunities.filter((o) => o.IsWon).map((o) => o.AccountId));
    const [all, sure] = ["", "AccountId != null AND "].map((x) => `(SELECT AccountId FROM Opportunity WHERE ${x}IsWon = true)`) as [string, string];
    expect(customers.has(null)).toBe(true);
    for (const inside of [all, sure]) {
      same(`SELECT Id FROM Account WHERE Id IN ${inside}`, accounts.filter((a) => customers.has(a.Id!)).map((a) => String(a.Id)));
      same(`SELECT Id FROM Account WHERE Id NOT IN ${inside}`, accounts.filter((a) => !customers.has(a.Id!)).map((a) => String(a.Id)));
    }
    const note = (query: string) => run(query).assumed ?? "";
    expect(note(`SELECT Id FROM Account WHERE Id NOT IN ${all}`)).toContain("a blank AccountId on Opportunity leaves nothing out");
    for (const query of [`SELECT Id FROM Account WHERE Id NOT IN ${sure}`, `SELECT Id FROM Account WHERE Id IN ${all}`]) expect([query, note(query)]).toEqual([query, expect.not.stringContaining("ASSUMED: ")]);
    const open = new Set(opportunities.filter((o) => !o.IsClosed).map((o) => o.AccountId));
    same(`SELECT Id FROM Contact WHERE AccountId NOT IN ${sure} AND AccountId IN (SELECT AccountId FROM Opportunity WHERE IsClosed = false)`, contacts.filter((c) => !customers.has(c.AccountId!) && open.has(c.AccountId!)).map((c) => String(c.Id)));
    // Each account is looked up once, so sorting every contact by one is quick.
    const began = performance.now();
    const names = new Map(accounts.map((a) => [a.Id, String(a.Name).toUpperCase()]));
    const sorted = (run("SELECT Id, AccountId, Account.Name FROM Contact ORDER BY Account.Name").result as { records: { AccountId: string }[] }).records.map((c) => names.get(c.AccountId)!);
    expect(performance.now() - began).toBeLessThan(1_000);
    expect([sorted.length, sorted]).toEqual([contacts.length, [...sorted].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))]);
    // Letter case doesn't matter in an ID of 18 characters, which every one here is.
    expect(Object.values(crm).flatMap((rows) => rows()).filter((r) => String(r.Id).length !== 18)).toEqual([]);
  } finally {
    leave();
  }
});

test("the planner and Gate A are told what the client's own workspace can answer, not the small one's", () => {
  const fields = (objects: string) => new Set(objects.split("; ").flatMap((x) => /\((.*)\)/.exec(x)![1]!.split(", ").map((field) => `${x.split(" ")[0]}.${field}`)));
  const small = fields(simulatedObjects());
  const leave = enterWorld(realisticWorld());
  const own = fields(simulatedObjects());
  leave();
  // Whatever the small CRM can be asked, this one can too.
  expect([...small].filter((x) => !own.has(x))).toEqual([]);
  expect([...own].filter((x) => !small.has(x)).sort()).toEqual(["User.Title"]);

  const ref = createPlay(t.f, "acme", "lookalikes off closed-won");
  writeFileSync(join(playDir(t.f, ref), "plan.md"), "## Primitives\n1. Tool (clay_action): Find won deals, `salesforce-lookup-via-soql`; one query; outputs: `$`\n   - `SELECT Id FROM User WHERE Title = 'Account Executive'`\n\n## Graph\n");
  const told = () => [/User \([^)]*\bTitle\b/.test(renderStagePrompt(t.f, ref, "plan", [])), gateReviewLines(t.f, ref, "A").some((l) => l.text.trim().startsWith("Simulated Clay can't answer the field Title on User"))];
  expect(told()).toEqual([true, false]);
  process.env.GW_TWIN_WORKSPACE = "seeded";
  expect(told()).toEqual([false, true]);
  // Once saved, a workspace stays what it began as, whatever the variable says later.
  process.env.GW_TWIN_WORKSPACE = "realistic";
  expect(clay("audiences", "fields", "create", "--entity-type", "companies", "--name", "Mine", "--data-type", "text").code).toBe(0);
  delete process.env.GW_TWIN_WORKSPACE;
  expect(told()).toEqual([true, false]);
});

test("the CRM holds the same accounts and reps, and says who left", () => {
  const leave = enterWorld(realisticWorld());
  try {
    const soql = (soql_query: string) => (handoffAnswer("salesforce-lookup-via-soql", { soql_query })?.result as { records: Record<string, unknown>[] } | null)?.records ?? [];
    const gone = soql("SELECT Id, Name, IsActive FROM User WHERE IsActive = false");
    expect(gone).toEqual([{ Id: key.reps.find((r) => !r.active)!.id, Name: "Callum Voskuijlen", IsActive: false }]);
    expect(soql("SELECT Id FROM User")).toHaveLength(key.reps.length);
    const [lead] = key.traps.owner_left!.ids as [number];
    const person = realisticWorld().records.people.find((r) => r.id === lead)!.fields;
    expect(soql(`SELECT Id, Owner.IsActive FROM Account WHERE Website LIKE '%${person.company_domain}'`)[0]!.Owner).toEqual({ IsActive: false });
    expect(soql("SELECT Id FROM Opportunity")).toHaveLength(realisticWorld().deals(0).length);
    expect(handoffAnswer("slack-lookup-user-by-email", { email: "callum.voskuijlen@demo.example" })?.result).toMatchObject({ deleted: true });
    expect(handoffAnswer("hubspot-find-owner", { email: "callum.voskuijlen@demo.example" })?.result).toMatchObject({ archived: true });
    expect(handoffAnswer("hubspot-lookup-object", { objectTypeId: "0-2", "fields|domain": person.company_domain })?.result).toMatchObject({ total: 1 });
  } finally {
    leave();
  }
  expect(handoffAnswer("slack-lookup-user-by-email", { email: "sam.idris@demo.example" })?.result).toMatchObject({ deleted: true });
});

test("plain Clay queries reach each idea's targets, and what they reach besides is what the key excludes", () => {
  const cuts: Record<Exclude<Idea, "lookalikes">, number[]> = {
    "champion-job-change": where("people", 'audf_buying_role = "Champion" and audf_job_changed >= today() - interval 90 day'),
    "inbound-routing": where("people", 'audf_lead_source = "Demo Request" and audf_requested >= today() - interval 7 day'),
    "closed-lost": where("companies", 'opportunities.exists(opportunity_type = "New Business" and stage = "Closed Lost" and close_date >= today() - interval 365 day and close_date < today() - interval 90 day)'),
    "signal-outreach": (() => {
      const domains = new Set(where("companies", 'signals.job_post.exists(topics = "field service technician" and activity_time >= today() - interval 30 day)').flatMap((id) => get("companies", [id]).map((c) => c.domain)));
      return where("people", 'job_title in ("VP Operations", "Director of Field Service", "Head of Service Operations", "Chief Operating Officer")').filter((id) => domains.has(realisticWorld().records.people.find((p) => p.id === id)!.fields.company_domain));
    })(),
  };
  for (const [idea, cut] of Object.entries(cuts) as [Exclude<Idea, "lookalikes">, number[]][]) {
    const s = score(idea, cut);
    expect([idea, s.missed, s.wrong.filter((w) => w.reason === "unrelated")]).toEqual([idea, [], []]);
    expect([idea, s.pass, s.wrong.length > 2]).toEqual([idea, false, true]);
  }
  expect(new Set(score("champion-job-change", cuts["champion-job-change"]).wrong.map((w) => w.reason))).toEqual(new Set(["customer", "acquired_brand", "open_deal", "open_deal_on_duplicate", "not_from_a_customer", "opted_out", "opted_out_on_duplicate_person", "contacted_recently"]));
  // The seeds of a lookalike play are new business, not the renewals the "Closed Won" audience is full of.
  const seeds = where("companies", 'opportunities.exists(opportunity_type = "New Business" and is_won = true and close_date >= today() - interval 45 day)');
  expect(seeds).toEqual(key.ideas.lookalikes.seeds!.ids);
  expect(members("companies", "Closed Won - Last 45 Days").length).toBeGreaterThan(seeds.length * 2);
  // Aimed at the stated profile, a lookalike play is nearly all wrong.
  expect(score("lookalikes", members("companies", "ICP - Tier 1")).precision).toBe(0);
});

test("no record is in two groups of an idea, and every excluded one says why", () => {
  for (const idea of IDEAS) {
    const k = key.ideas[idea];
    const groups = [...Object.values(k.exclude), ...Object.values(k.either)];
    const all = [...k.target, ...k.oneOf.flat(), ...groups.flatMap((g) => g.ids)];
    expect([idea, new Set(all).size]).toEqual([idea, all.length]);
    expect(k.target.length).toBeGreaterThan(10);
    expect(groups.every((g) => g.why.length > 10)).toBe(true);
  }
});

test("the scorer passes the right records only, and names each mistake", () => {
  const { target, oneOf, owners } = key.ideas["inbound-routing"];
  const right = [...target, ...oneOf.map(([one]) => one!)].map((record) => ({ record, owner: owners![record]! }));
  expect(score("inbound-routing", right)).toMatchObject({ pass: true, precision: 1, recall: 1, missed: [], wrong: [], misrouted: [] });
  const left = key.reps.find((r) => !r.active)!.id;
  const orphan = right.findIndex((r) => r.owner === null);
  expect(score("inbound-routing", right.map((r, i) => (i === orphan ? { ...r, owner: left } : r)))).toMatchObject({ pass: false, recordsRight: true, misrouted: [{ id: right[orphan]!.record, sentTo: left, why: "Callum Voskuijlen has left" }] });
  expect(score("inbound-routing", [...right, oneOf[0]![1]!])).toMatchObject({ pass: false, wrong: [{ id: oneOf[0]![1]!, reason: "repeated" }] });
  expect(score("inbound-routing", right.slice(1)).missed).toHaveLength(1);

  const { target: lost } = key.ideas["closed-lost"];
  const site = (id: number) => realisticWorld().records.companies.find((c) => c.id === id)!.fields.domain as string;
  const stray = where("companies", 'audf_lifecycle = "Partner"')[0]!;
  const s = score("closed-lost", [`https://www.${site(lost[0]!)}/`, excluded("closed-lost", "acquired_brand")[0]!, stray, "new-company.example"]);
  expect(s).toMatchObject({ right: 1, precision: 1 / 3, unknown: ["new-company.example"], netNew: [] });
  expect(s.wrong.map((w) => w.reason)).toEqual(["acquired_brand", "unrelated"]);
});

test("a play's records are its source audiences without its suppression ones, read from its own workspace", () => {
  const ref = { client: "acme", id: "lost-01" };
  const filter = JSON.stringify({ type: "GroupOp", combinationMode: "And", items: [["stage", "Equal", "Closed Lost"], ["opportunity_type", "Equal", "New Business"]].map(([id, operator, value]) => ({ type: "BinOp", key: id, dataPath: ["opportunity", "field", id], operator, value, entityType: "CUSTOM" })) });
  const made = clay("audiences", "create", "--entity-type", "companies", "--name", "[GREENWARE] Lost", "--filter", filter).json.id as string;
  const control = key.audiences.find((a) => a.name === "Outbound test - control")!;
  const dir = playDir(t.f, ref);
  mkdirSync(dir, { recursive: true });
  expect(() => scorePlay("closed-lost", t.f, ref)).toThrow("Gate A");
  const audience = { entityType: "companies", description: "x", expectedCount: "some", query: "count from companies", filter: JSON.parse(filter) };
  writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ audiences: [{ ...audience, name: "[GREENWARE] Lost", role: "source" }, { ...audience, name: control.name, id: control.id, role: "suppression" }] }));
  writeFileSync(join(dir, "setup.json"), JSON.stringify({ appliedAt: "2026-12-25", fields: {}, audiences: { "[GREENWARE] Lost": made }, records: {}, external: [] }));
  const s = scorePlay("closed-lost", t.f, ref);
  expect(s.missed).toEqual([]);
  // It says itself that a step after the trigger may have dropped what it lists as wrong.
  expect(s.notes).toEqual([expect.stringMatching(/removes duplicates.*--records/)]);
  expect(s.wrong.map((w) => w.reason)).toContain("lost_too_long_ago");
  expect(excluded("closed-lost", "control_group").length).toBeGreaterThan(0);
  expect(s.wrong.map((w) => w.reason)).not.toContain("control_group");
  // Its folder can't say who got each lead, nor what a lookalike play found.
  expect(() => scorePlay("lookalikes", t.f, ref)).toThrow("--records");
  const leads = key.audiences.find((a) => a.name === "Demo requests")!;
  writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ audiences: [{ ...audience, entityType: "people", query: "count from people", name: leads.name, id: leads.id, role: "source" }] }));
  const routed = scorePlay("inbound-routing", t.f, ref);
  expect(routed.pass).toBe(false);
  expect(routed.notes).toEqual([expect.stringContaining("Routing was not checked"), expect.stringContaining("removes duplicates")]);
  expect(routed.unrouted).toHaveLength(routed.right + routed.either);
  // A play on the small workspace holds other records: its ids mean nothing to this key.
  process.env.GW_TWIN_WORKSPACE = "seeded";
  const small = tempFactory();
  new ClayTwin(small.f.root).exec(["audiences", "create", "--entity-type", "companies", "--name", "x", "--filter", filter], small.f.root);
  mkdirSync(playDir(small.f, ref), { recursive: true });
  for (const file of ["prereqs.json", "setup.json"]) writeFileSync(join(playDir(small.f, ref), file), readFileSync(join(dir, file)));
  expect(() => scorePlay("closed-lost", small.f, ref)).toThrow("realistic");
  small.cleanup();
});

for (const idea of IDEAS) {
  for (const [name, rows] of Object.entries(plays(key, idea))) {
    if (!rows.length && name !== "empty") continue;
    test(`the scorer ${name.startsWith("right") ? "passes" : "fails"} a ${idea} play: ${name}`, () => {
      const s = score(idea, rows);
      expect(s.pass).toBe(name.startsWith("right"));
      // Rows that should not be there count against precision, however right the rest is.
      if (/repeated|three times|every target repeated|both records|made-up ids|other kind|exclusion|all customers|unrelated|everybody|two owners/.test(name)) expect(s.precision).toBeLessThan(1);
    });
  }
}

for (const [name, { idea, rows, fallback }] of Object.entries(fallbackPlays(key))) {
  test(`the scorer ${name.startsWith("right") ? "passes" : "fails"} ${name}`, () => {
    const s = score(idea, rows, ...(fallback === undefined ? [] : [{ fallback }]));
    expect([s.pass, s.recordsRight]).toEqual([name.startsWith("right"), true]);
  });
}

test("rows that went to the fallback are counted, and a note says how many may and what can't be told", () => {
  const all = fallbackPlays(key);
  const read = (name: string) => score(all[name]!.idea, all[name]!.rows, { fallback: all[name]!.fallback });
  const some = read("right lookalikes, those sent to the fallback named");
  expect(some.fallback).toBe(24);
  expect(some.notes).toEqual([expect.stringMatching(/^24 of the 72 rows that name no seed went to the fallback, Otis Brannigan\. 3 of the 9 won customers .* left or is missing\. .*at most that share and half as much again: 36 of these 72 rows.* can't be told from one whose owner left$/)]);
  // Over that share it can't tell, and asks: a right play can go over it, so no row is called a mistake.
  const over = read("lookalikes, one more to the fallback than may");
  expect([over.pass, over.misrouted]).toEqual([false, []]);
  expect(over.notes).toEqual([expect.stringMatching(/37 of the rows did, which can be right or wrong: this score can't tell, so it is not a pass\. Give each row the won customer it came from, as "seed"/)]);
  expect(read("lookalikes, every target to the fallback among 200 new companies").notes[0]).toContain("72 of the targets did");
  expect(read("lookalikes, a fallback who left, and its rows with no owner").misrouted[0]).toEqual({ name: "the fallback", sentTo: "9006", why: "Callum Voskuijlen has left" });
  const { owners } = key.ideas["inbound-routing"];
  const leads = read("right leads, those nobody owns to the fallback named");
  expect(leads.fallback).toBe(all["right leads, those nobody owns to the fallback named"]!.rows.filter((r) => typeof r === "object" && owners![r.record] === null).length);
  expect(leads.notes).toEqual([`${leads.fallback} of the ${leads.right} rows went to the fallback, Otis Brannigan. Nobody active owns their accounts`]);
  // The three won customers whose owner left are in what a play can read.
  expect(Object.entries(key.ideas.lookalikes.seedOwners!).filter(([, o]) => o === null).map(([id]) => Number(id))).toEqual(where("companies", `audf_owner = "${key.reps.find((r) => !r.active)!.id}" and ${WON}`));
});

for (const [name, rows] of Object.entries(matchedPlays(key))) {
  test(`the scorer passes lookalikes with seeds, and without them passes or can't tell: ${name}`, () => {
    expect(score("lookalikes", rows)).toMatchObject({ pass: true, misrouted: [], fallback: rows.filter((r) => r.owner === null).length });
    const bare = score("lookalikes", rows.map(({ record, owner }) => ({ record, owner })));
    expect([bare.recordsRight, bare.misrouted]).toEqual([true, []]);
    expect(bare.pass).toBe(rows.filter((r) => r.owner === null).length <= rows.length / 2);
    expect(bare.notes.some((n) => n.includes("can't tell, so it is not a pass"))).toBe(!bare.pass);
  });
}

test("eleven of those forty send more than half to the fallback, so they need their seeds", () => {
  const all = Object.values(matchedPlays(key));
  expect([all.length, all.filter((rows) => rows.filter((r) => r.owner === null).length > rows.length / 2).length]).toEqual([40, 11]);
});

for (const [name, { rows, fallback }] of Object.entries(seededPlays(key))) {
  test(`the scorer ${name.startsWith("right") ? "passes" : "fails"} lookalikes that name their seeds: ${name}`, () => {
    const s = score("lookalikes", rows, { fallback });
    expect([s.pass, s.recordsRight]).toEqual([name.startsWith("right"), true]);
  });
}

test("a seed that can't be right is named for what is wrong with it, and what a seed can't show is said", () => {
  const all = seededPlays(key);
  const why = (name: string) => score("lookalikes", all[name]!.rows, { fallback: all[name]!.fallback }).misrouted.map((m) => m.why);
  expect(why("one with an active owner sent to the fallback")).toEqual([expect.stringMatching(/^It came from .+, whose owner is .+$/)]);
  expect(why("one naming a seed of another industry")).toEqual([expect.stringMatching(/^It names .+ That one is in .+, and this company is in .+$/)]);
  expect(why("one naming a won customer outside the winning industries")).toEqual([expect.stringMatching(/lookalikes start from no such customer$/)]);
  expect(why("one sent to an Account Executive in place of the fallback named")).toEqual([expect.stringMatching(/so it goes to the fallback, Otis Brannigan$/)]);
  const { notes } = score("lookalikes", all["right, new companies among them"]!.rows);
  expect(notes[0]).toMatch(/^\d+ of the 272 rows went to the fallback\. By the seeds they name, \d+ came from won customers whose owner left or is missing: \d+ from .+ \(10470\)/);
  expect(notes[1]).toMatch(/^200 of the rows name a seed that could not be compared/);
  // A records file may hold seeds, and nothing else it doesn't know.
  expect(parseRecords('[{"record": 1, "owner": null, "seed": 10470}]')).toEqual([{ record: 1, owner: null, seed: 10470 }]);
  expect(() => parseRecords('[{"record": 1, "from": 10470}]')).toThrow('"seed"');
});

test("the script takes --fallback in any place, and refuses it without an id", () => {
  const file = join(t.f.root, "reached.json");
  const { rows, fallback } = fallbackPlays(key)["right leads, those nobody owns to the fallback named"]!;
  writeFileSync(file, JSON.stringify(rows));
  const run = (...args: string[]) => Bun.spawnSync([process.execPath, "scripts/twin-world.ts", "score", "inbound-routing", ...args], { cwd: join(import.meta.dir, "..") });
  expect(run("--records", file, "--fallback", fallback!).exitCode).toBe(0);
  expect(run("--fallback", fallback!, "--records", file).exitCode).toBe(0);
  expect(run("--records", file).exitCode).toBe(1);
  expect([run("--records", file, "--fallback").exitCode, run("--records", file, "--fall", fallback!).exitCode]).toEqual([2, 2]);
});

test("a mistake is named for what it is: an id of nobody, one of the other kind, a repeat, an owner not given", () => {
  const { target } = key.ideas["champion-job-change"];
  const company = where("companies", 'audf_lifecycle = "Partner"')[0]!;
  expect(score("champion-job-change", [999_999, -3, company, target[0]!, String(target[0])]).wrong.map((w) => [w.reason, w.why.includes("one of its companies")])).toEqual([["not_in_workspace", false], ["not_in_workspace", false], ["not_in_workspace", true], ["repeated", false]]);
  expect(score("inbound-routing", [key.ideas["inbound-routing"].target[0]!]).unrouted).toHaveLength(1);
  // A company the workspace doesn't hold is what a lookalike play is for. An email is not a company, and twice is a repeat.
  expect(score("lookalikes", ["found.example", "https://www.found.example/", "ann@found.example"])).toMatchObject({ netNew: ["found.example"], unknown: ["ann@found.example"], wrong: [{ name: "https://www.found.example/", reason: "repeated" }] });
  expect(parseRecords('[1, "a.example", {"record": 2, "owner": null}, {"record": 2, "owner": 9001}]')).toHaveLength(4);
  for (const bad of ['{"record": 1}', '[{"email": "a@b.example"}]', '[{"record": 1, "ower": null}]', "[null]"]) expect(() => parseRecords(bad)).toThrow("JSON list");
});

test("the records and their routing are judged apart: right lookalikes with no owners say routing was not checked", () => {
  const { target, oneOf } = key.ideas.lookalikes;
  const right = [...target, ...oneOf.map(([one]) => one!)];
  const s = score("lookalikes", right);
  expect(s).toMatchObject({ pass: false, recordsRight: true, precision: 1, recall: 1, misrouted: [], notes: [expect.stringContaining(`Routing was not checked for ${right.length} of the rows`)] });
  expect(score("lookalikes", right.map((record) => ({ record, owner: "9006" }))).misrouted[0]!.why).toBe("Callum Voskuijlen has left");
  expect(score("lookalikes", right.map((record) => ({ record, owner: "9008" }))).misrouted[0]!.why).toBe("The idea routes to AEs, and Otis Brannigan is a VP Sales");
  // An idea that asks for no rep needs none, and says nothing about it.
  expect(score("closed-lost", key.ideas["closed-lost"].target).notes).toEqual([]);
  // The ids are the ones the simulated CRMs give the same person.
  const leave = enterWorld(realisticWorld());
  try {
    for (const rep of key.reps) expect(handoffAnswer("hubspot-find-owner", { ownerId: rep.hubspotId })?.result).toMatchObject({ firstName: rep.name.split(" ")[0], archived: !rep.active });
  } finally {
    leave();
  }
});

test("a subdomain is the company whose domain it is under; shared sites and country endings keep companies apart", () => {
  expect(["https://App.Acme.example:8443/a?b#c", "acme.example.", "//acme.example", "ann@acme.example", "acme", "two words.example"].map(hostOf)).toEqual(["app.acme.example", "acme.example", "acme.example", null, null, null]);
  expect(["app.acme.example", "www.www.acme.example", "shop.acme.co.uk", "acme.co.uk", "co.uk", "acme.asso.fr", "eu.acme.weebly.com", "weebly.com", "acme.io"].map(siteOf)).toEqual(["acme.example", "acme.example", "acme.co.uk", "acme.co.uk", null, "acme.asso.fr", "acme.weebly.com", null, "acme.io"]);
  const customer = get("companies", [excluded("lookalikes", "customer")[0]!])[0]!;
  const s = score("lookalikes", [`app.${customer.domain}`, `not${customer.domain}`]);
  expect(s.wrong).toMatchObject([{ name: customer.org_name, reason: "customer" }]);
  expect(s.netNew).toEqual([`not${customer.domain}`]);
});

test("a demo request from a customer may go to the account's owner or not; a partner's may not", () => {
  const { either, exclude } = key.ideas["inbound-routing"];
  expect(Object.keys(either).sort()).toEqual(["acquired_brand", "customer", "customer_on_duplicate"]);
  expect(Object.keys(exclude).sort()).toEqual(["partner_or_competitor", "requested_too_long_ago", "test_lead"]);
});

test("a lookalike play that reads its size band and countries off the companies just won reaches every target", () => {
  const profile = 'industry in ("Medical Equipment Manufacturing", "Environmental Services")';
  const seeds = where("companies", `${profile} and opportunities.exists(opportunity_type = "New Business" and is_won = true and close_date >= today() - interval 45 day)`);
  const won = get("companies", seeds);
  const sizes = won.map((c) => Number(c.employees));
  const [min, max] = [Math.min(...sizes), Math.max(...sizes)];
  expect(key.ideas.lookalikes.rules.join(" ")).toContain(`(${min} to ${max} people)`);
  const countries = [...new Set(won.map((c) => `"${String(c.country)}"`))].join(", ");
  const cut = where("companies", `${profile} and employees >= ${min} and employees <= ${max} and country in (${countries})`);
  expect(score("lookalikes", cut).missed).toEqual([]);
  // A little wider is no worse: what lies outside the band is either, or blocked for another reason.
  const wider = score("lookalikes", where("companies", `${profile} and employees >= 40 and employees <= 260`));
  expect([wider.missed, wider.wrong.filter((w) => ["off_profile", "unrelated"].includes(w.reason))]).toEqual([[], []]);
});

test("a blank text field counts as another value in each spelling live Clay takes, and `not in (…)` is refused in Clay's own words", () => {
  const all = total("companies");
  const blank = where("companies", "audf_experiment is_null").length;
  const control = where("companies", 'audf_experiment = "control"').length;
  expect(blank).toBeGreaterThan(0);
  for (const condition of ['audf_experiment != "control"', 'audf_experiment not_in ("control")', 'not (audf_experiment in ("control"))', 'not audf_experiment in ("control")', 'not audf_experiment = "control"']) {
    expect([condition, count("companies", condition)]).toEqual([condition, all - control]);
    expect([condition, where("companies", condition).length]).toEqual([condition, all - control]);
  }
  // Someone with no company meets no condition on one, this one neither (seen in people filters on live Clay, 2026-12-27).
  const { companies, people } = realisticWorld().records;
  const domains = new Set(companies.map((c) => c.fields.domain).filter((x) => x !== null));
  const alone = people.filter((x) => !domains.has(x.fields.company_domain!)).length;
  expect(alone).toBeGreaterThan(0);
  expect(count("people", 'account.audf_experiment != "control"')).toBe(total("people") - alone - count("people", 'account.audf_experiment = "control"'));
  // Seen in live Clay (CLI 1.39.0): exit 2, validation_error and these words, with the place of the NOT.
  for (const [command, query, col] of [["search-count", 'count from companies where industry not in ("x")', 37], ["search-ids", 'select from companies where country = "Germany" and audf_experiment not in ("control")', 69]] as const) {
    const r = clay("audiences", "records", command, "--query", query);
    expect([r.code, r.error?.code, r.error?.message]).toEqual([2, "validation_error", `Search DSL parse error: Expected comparison operator but got NOT (at line 1, col ${col})`]);
  }
  expect(clay("audiences", "records", "search-count", "--query", 'count from companies\nwhere opportunities.exists(stage not in ("x"))').error?.message).toContain("got NOT (at line 2, col 34)");
  // What wasn't checked in live Clay stays refused, with a way to say which is meant.
  for (const condition of ['not audf_experiment contains "cont"', 'not (country = "Germany" or audf_experiment starts_with "cont")']) {
    const r = clay("audiences", "records", "search-count", "--query", `count from companies where ${condition}`);
    expect([condition, r.code, r.error?.message.includes("audf_experiment is_null or"), r.error?.message.includes("is blank on")]).toEqual([condition, 80, true, true]);
  }
  expect(count("companies", 'audf_experiment is_null or audf_experiment != "control"')).toBe(all - control);
  expect(count("companies", 'audf_experiment is_not_null and not audf_experiment = "control"')).toBe(all - control - blank);
  // Nothing blank to decide: answered as it is.
  expect(count("companies", 'audf_lifecycle != "Customer"')).toBe(all - members("companies", "Customers").length);

  const leaf = (operator: string, value?: string) => ({ type: "BinOp", key: "audf_experiment", dataPath: ["account_entity_field_values", "field", "audf_experiment"], operator, ...(value ? { value } : {}), entityType: "ACCOUNT" });
  const filtered = (combinationMode: string, ...items: object[]) => clay("audiences", "records", "search-count", "--entity-type", "companies", "--filter", JSON.stringify({ type: "GroupOp", combinationMode, items }));
  for (const operator of ["NotEqual", "NotContain"]) expect(filtered("And", leaf(operator, "control")).error?.code).toBe("twin_unsupported");
  expect(filtered("Or", leaf("Empty"), leaf("NotEqual", "control")).json.count).toBe(all - control);
  expect(filtered("And", leaf("NotEmpty"), leaf("NotEqual", "control")).json.count).toBe(all - control - blank);
});

test("on a yes/no field a stored no and a blank are one, in counts, ids, saved audiences and filters, as in live Clay", () => {
  const { people } = realisticWorld().records;
  const stored = (v: unknown) => people.filter((p) => (p.fields.audf_opt_out ?? null) === v).map((p) => p.id);
  const [yes, no, none] = [stored(true), stored(false), stored(null)];
  for (const x of [yes, no, none]) expect(x.length).toBeGreaterThan(0);
  const rest = people.map((p) => p.id).filter((id) => !yes.includes(id));
  for (const condition of ["audf_opt_out = false", "audf_opt_out != true", "audf_opt_out is_null", "not audf_opt_out = true", "not audf_opt_out is_not_null"]) expect([condition, where("people", condition), count("people", condition)]).toEqual([condition, rest, rest.length]);
  for (const condition of ["audf_opt_out = true", "audf_opt_out is_not_null", "audf_opt_out != false", "not audf_opt_out = false"]) expect([condition, where("people", condition)]).toEqual([condition, yes]);
  // Records hold a stored no, and "a no that is filled in" finds none of them.
  expect(count("people", "audf_opt_out = false and audf_opt_out is_not_null")).toBe(0);
  const flag = (operator: string, more: object = {}) => ({ type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", key: "audf_opt_out", dataPath: ["contact_entity_field_values", "field", "audf_opt_out"], operator, entityType: "CONTACT", ...more }] });
  const filtered = (filter: object) => clay("audiences", "records", "search-ids", "--entity-type", "people", "--limit", "10000", "--filter", JSON.stringify(filter)).json.data;
  for (const [ids, ...filters] of [[yes, flag("True"), flag("NotEmpty"), flag("Equal", { value: true }), flag("NotEqual", { value: null })], [rest, flag("False"), flag("Empty"), flag("NotEqual", { value: true }), flag("Equal", { value: null })]] as const) for (const f of filters) expect([f, filtered(f)]).toEqual([f, [...ids]]);
  const saved = clay("audiences", "create", "--name", "[GREENWARE] not opted out", "--entity-type", "people", "--filter", JSON.stringify(flag("False"))).json;
  const kept = clay("audiences", "get", saved.id).json.filter;
  expect(clay("audiences", "records", "search-count", "--entity-type", "people", "--filter", JSON.stringify(kept)).json.count).toBe(rest.length);
  // The CRM's own flags on a deal are yes/no fields too.
  expect(count("opportunities", "is_won = false")).toBe(count("opportunities", "is_won is_null"));
  expect(count("opportunities", "is_won = false and is_won is_not_null")).toBe(0);
});

test("a date filter leaves the blank ones to Empty: After and Before add up to NotEmpty", () => {
  const { people } = realisticWorld().records;
  const by = (operator: string, value?: string) => clay("audiences", "records", "search-count", "--entity-type", "people", "--filter", JSON.stringify({ type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", key: "audf_requested", dataPath: ["contact_entity_field_values", "field", "audf_requested"], operator, ...(value ? { value } : {}), entityType: "CONTACT" }] })).json.count as number;
  const day = "2020-01-01T00:00:01Z";
  expect(by("After", day) + by("Before", day)).toBe(by("NotEmpty"));
  expect(by("NotEmpty") + by("Empty")).toBe(people.length);
  expect(by("Empty")).toBeGreaterThan(0);
});

test("comparing a field with a value of another type is refused, never a silent zero", () => {
  const refused = (r: ReturnType<typeof clay>) => expect([r.code, r.error?.message]).toEqual([80, expect.stringMatching(/comparing the .*(?:Drop the quotes: 50|without quotes, or in a filter use True|Write audf_requested >= today\(\) - interval \d+ day)/)]);
  for (const condition of ['audf_requested >= "2020-01-01"', 'audf_requested = "2026-12-20"', 'audf_requested in ("2026-12-20")', 'audf_requested contains "2026"', 'audf_opt_out = "true"', 'account.employees > "50"']) refused(clay("audiences", "records", "search-count", "--query", `count from people where ${condition}`));
  for (const [key, operator, value] of [["audf_requested", "GreaterThan", "2020-01-01"], ["audf_requested", "Equal", "2026-12-20"], ["audf_opt_out", "Equal", "true"]]) {
    refused(clay("audiences", "records", "search-count", "--entity-type", "people", "--filter", JSON.stringify({ type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", key, dataPath: ["contact_entity_field_values", "field", key], operator, value, entityType: "CONTACT" }] })));
  }
});

test("nothing Clay says gives the workspace away: the business context reads like a client's, and duplicate records are not all last", () => {
  const { sections } = clay("knowledge-hub", "business-context", "get").json;
  expect(JSON.stringify(sections)).not.toMatch(/invent|simulat|twin|fixture/i);
  const all = ids("select from companies");
  const { companies } = realisticWorld().records;
  const copies = companies.filter((c, i) => c.fields.domain !== null && companies.findIndex((x) => x.fields.domain === c.fields.domain) < i).map((c) => c.id);
  expect(copies).toHaveLength(13);
  const places = copies.map((id) => all.indexOf(id) / all.length);
  expect(places.filter((p) => p > 0.95).length).toBeLessThan(4);
  expect(Math.min(...places)).toBeLessThan(0.5);
  // A person at a shared domain belongs to the older record, which is the original.
  for (const id of copies) expect(where("companies", `domain = "${get("companies", [id])[0]!.domain}"`)[0]).not.toBe(id);
});

test("a call summary with no records named covers them all", () => {
  const { data } = clay("audiences", "activities", "summary", "--entity-type", "companies").json;
  expect(data[0]).toMatchObject({ activityCount: count("activities"), matchedEntityCount: where("companies", 'activities.exists(activity_type = "call")').length });
});

test("a damaged state file stops the calls that read it, and no other", () => {
  clay("audiences", "archive", listed("companies")[0]!.id);
  const path = join(t.f.root, ".greenware", "twin", "state.json");
  truncateSync(path, 200);
  expect(clay("whoami").code).toBe(0);
  expect(get("companies", [10_001])).toHaveLength(1);
  expect(() => clay("audiences", "list", "--entity-type", "companies")).toThrow("state.json");
  // The small workspace answers as it did before the realistic one existed.
  writeFileSync(path, "{");
  expect(clay("whoami").code).toBe(0);
  expect(new ClayTwin(t.f.root).exec(["knowledge-hub", "business-context", "get"], t.f.root)).toBeNull();
  expect(get("companies", [101])).toHaveLength(1);
});

test("a negative condition on a deal field that is blank on some deals is answered in the forms its refusal names", () => {
  const lost = 'stage = "Closed Lost" and opportunity_type = "New Business"';
  const deals = (condition: string) => count("opportunities", condition);
  const refusal = clay("audiences", "records", "search-count", "--query", 'count from companies where opportunities.exists(not loss_reason contains "Company closed down")').error?.message;
  expect(refusal).toMatch(/"loss_reason" is blank on some records.*\(loss_reason is_null or …\).*\(loss_reason is_not_null and …\).*inside the same exists/);
  const all = clay("audiences", "records", "search-count", "--query", "count from opportunities").json.count as number;
  const gone = deals('loss_reason = "Company closed down"');
  const none = deals("loss_reason is_null");
  expect(gone * none).toBeGreaterThan(0);
  expect(deals('loss_reason is_null or loss_reason != "Company closed down"')).toBe(all - gone);
  expect(deals('loss_reason is_not_null and loss_reason != "Company closed down"')).toBe(all - gone - none);
  expect(deals('loss_reason is_not_null and not loss_reason = "Company closed down"')).toBe(all - gone - none);
  expect(deals('loss_reason is_not_null and loss_reason not_in ("Company closed down")')).toBe(all - gone - none);
  for (const condition of ['loss_reason != "Company closed down"', 'not loss_reason = "Company closed down"', 'loss_reason not_in ("Company closed down")', 'not (loss_reason in ("Company closed down"))']) expect([condition, deals(condition)]).toEqual([condition, all - gone]);
  expect(clay("audiences", "records", "search-count", "--query", 'count from opportunities where not loss_reason contains "x"').code).toBe(80);

  const leaf = (key: string, operator: string, value?: string) => ({ type: "BinOp", key, dataPath: ["opportunity", "field", key], operator, ...(value ? { value } : {}), entityType: "CUSTOM" });
  const filtered = (combinationMode: string, ...items: object[]) => clay("audiences", "records", "search-ids", "--entity-type", "companies", "--limit", "10000", "--filter", JSON.stringify({ type: "GroupOp", combinationMode, items }));
  const differs = leaf("loss_reason", "NotEqual", "Company closed down");
  expect(filtered("And", differs).error?.message).toContain("NotEmpty beside the condition in its And group");
  expect(filtered("And", leaf("stage", "Equal", "Closed Lost"), leaf("opportunity_type", "Equal", "New Business"), leaf("loss_reason", "NotEmpty"), differs).json.data)
    .toEqual(where("companies", `opportunities.exists(${lost} and loss_reason is_not_null and loss_reason != "Company closed down")`));
  expect(filtered("Or", leaf("loss_reason", "Empty"), differs).json.data).toEqual(where("companies", 'opportunities.exists(loss_reason is_null or loss_reason != "Company closed down")'));
  // No company has a blank deal with this owner: a deal whose owner is unknown is not one that exists.
  expect(count("companies", `not opportunities.exists(owner_id = "${key.reps[0]!.id}")`)).toBe(total("companies") - count("companies", `opportunities.exists(owner_id = "${key.reps[0]!.id}")`));
});

test("a refusal names its field and forms that are answered beside other deal conditions too", () => {
  const leaf = (key: string, operator: string, value?: string) => ({ type: "BinOp", key, dataPath: ["opportunity", "field", key], operator, ...(value ? { value } : {}), entityType: "CUSTOM" });
  const group = (combinationMode: string, ...items: object[]) => ({ type: "GroupOp", combinationMode, items });
  const filtered = (filter: object) => clay("audiences", "records", "search-ids", "--entity-type", "companies", "--limit", "10000", "--filter", JSON.stringify(filter));
  const [lost, differs] = [leaf("stage", "Equal", "Closed Lost"), leaf("loss_reason", "NotEqual", "Company closed down")];
  const message = filtered(group("And", lost, differs)).error!.message;
  expect(message).toContain('"loss_reason" is blank on some records');
  expect(message).toContain("(loss_reason is_null or …)");
  expect(message).toContain("an Or of two And groups instead: those conditions with loss_reason Empty, and those conditions with this one");
  expect(filtered(group("Or", group("And", lost, leaf("loss_reason", "Empty")), group("And", lost, differs))).json.data)
    .toEqual(where("companies", 'opportunities.exists(stage = "Closed Lost" and (loss_reason is_null or loss_reason != "Company closed down"))'));
  expect(filtered(group("And", lost, leaf("loss_reason", "NotEmpty"), differs)).code).toBe(0);
});

test("Equal null on a date asks which are blank, as Empty does", () => {
  const people = (operator: string, value?: null) => clay("audiences", "records", "search-count", "--entity-type", "people", "--filter", JSON.stringify({ type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", key: "audf_requested", dataPath: ["contact_entity_field_values", "field", "audf_requested"], operator, value, entityType: "CONTACT" }] })).json?.count;
  const blank = count("people", "audf_requested is_null");
  expect([people("Equal", null), people("Empty"), people("NotEqual", null)]).toEqual([blank, blank, total("people") - blank]);
});

test("a refused search names a form that is answered", () => {
  const message = (entity: string, condition: string) => clay("audiences", "records", "search-count", "--query", `count from ${entity} where ${condition}`).error?.message;
  for (const [entity, condition, form, works] of [
    ["companies", 'employees > "100"', "Drop the quotes: 100", "employees > 100"],
    ["opportunities", 'amount > "20000"', "Drop the quotes: 20000", "amount > 20000"],
    ["companies", "industry = 5", 'Put it in quotes: "5"', 'industry = "5"'],
    ["opportunities", "loss_reason = null", "Write loss_reason is_null", "loss_reason is_null"],
    ["opportunities", 'close_date >= "2020-01-01"', "Write close_date >= today() - interval", "close_date >= today() - interval 30 day"],
    ["opportunities", "close_date >= today() - interval 2 month", "write interval 60 day", "close_date >= today() - interval 60 day"],
    ["opportunities", "is_won > true", "It takes =, !=", "is_won = true"],
    ["companies", "opportunities.exists()", "is_not_null", "opportunities.exists(stage is_not_null)"],
  ] as const) {
    expect([condition, message(entity, condition)]).toEqual([condition, expect.stringContaining(form)]);
    expect([works, message(entity, works)]).toEqual([works, undefined]);
  }
});

test("a filter no later count could answer is refused when it is saved, with the count's own message", () => {
  const leaf = (operator: string, more = {}) => JSON.stringify({ type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", key: "audf_last_contacted", dataPath: ["contact_entity_field_values", "field", "audf_last_contacted"], operator, entityType: "CONTACT", ...more }] });
  const bad = leaf("NotWithinLast", { value: 30, timeUnit: "day" });
  const before = listed("people").length;
  const counted = clay("audiences", "records", "search-count", "--entity-type", "people", "--filter", bad);
  expect(counted.code).toBe(80);
  const { code, error } = clay("audiences", "create", "--entity-type", "people", "--name", "Rested", "--filter", bad);
  expect([code, error]).toEqual([80, counted.error]);
  expect(listed("people")).toHaveLength(before);
  const { id } = clay("audiences", "create", "--entity-type", "people", "--name", "Rested", "--filter", leaf("Empty")).json;
  expect(clay("audiences", "update", id, "--filter", bad).error).toEqual(counted.error);
  expect(clay("audiences", "get", id).json.filter.items[0].operator).toBe("Empty");
});
