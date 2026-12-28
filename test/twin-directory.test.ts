import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PACKAGE_ROOT } from "../src/core/factory.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { handoffAnswer } from "../src/clay/twin-crm.ts";
import { directoryAnswer } from "../src/clay/twin-directory.ts";
import { deals, enterWorld, OWNER_ID, RECORDS } from "../src/clay/twin-records.ts";
import { EXPANSION, NEW_BUSINESS } from "../src/clay/twin-record-types.ts";
import { realisticWorld } from "../src/clay/twin-world/index.ts";
import { loadKey, score } from "../src/clay/twin-world/score.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

/** Simulated search and enrichment answer from the companies and people the workspace holds (ORCHID-782). */
setDefaultTimeout(60_000);

type Json = Record<string, any>;
const recording = JSON.parse(readFileSync(join(PACKAGE_ROOT, "fixtures", "twin", "recorded-handoff-actions.json"), "utf8")) as { actions: Json[] };
const search = (inputs: Json) => directoryAnswer("find-company-lookalikes-v2", inputs)!;
const enrich = (company_identifier: unknown, more: Json = {}) => directoryAnswer("cpj-enrich-company-v2", { company_identifier, ...more })!;
const people = (inputs: Json) => directoryAnswer("cpj-find-lists-of-people-v2", inputs)!;
const domains = (inputs: Json) => ((search(inputs).result?.companies ?? []) as { domain: string }[]).map((c) => c.domain);
const names = (inputs: Json) => ((people({ company_identifier: "northwind.example", ...inputs }).result?.people ?? []) as { name: string }[]).map((p) => p.name);

let t: TempFactory;
const chosen = process.env.GW_TWIN_WORKSPACE;
beforeEach(() => { t = tempFactory(); });
afterEach(() => {
  t.cleanup();
  if (chosen === undefined) delete process.env.GW_TWIN_WORKSPACE;
  else process.env.GW_TWIN_WORKSPACE = chosen;
});

test("enrichment gives a held company's own size, country and industry, the same every time; one nobody holds is not found", () => {
  const initech = enrich("initech.example");
  expect(initech.result).toMatchObject({ name: "Initech", domain: "initech.example", employee_count: 65, size: "51-200 employees", country: "United States", industry: "Financial Services", founded: null, annual_revenue: null });
  expect(enrich("initech.example")).toEqual(initech);
  // By the forms Clay's own description of the input names, with or without the type.
  const { clay_company_id, url } = initech.result as Json;
  for (const [id, type] of [["https://www.Initech.example/about", "company_domain"], [clay_company_id, "clay_company_id"], [Number(clay_company_id), undefined], [`${url}/`, undefined], [url, "company_linkedin_url"]] as const) expect([id, enrich(id, { company_identifier_type: type }).result]).toEqual([id, initech.result]);
  // An Audiences record id is not a Clay company ID, there or here; a name or a type that doesn't fit finds nothing either.
  for (const [id, type] of [["103"], ["nope.example"], ["shop.initech.example"], ["Initech"], [""], ["initech.example", "clay_company_id"], [url, "company_domain"]] as [string, string?][]) expect([id, enrich(id, { company_identifier_type: type })]).toEqual([id, expect.objectContaining({ result: null, note: expect.stringContaining("nothing found") })]);
  // A company only the CRM holds has what its account says. One Clay Search returned can be looked up too.
  expect(enrich("larkspur.example").result).toMatchObject({ name: "Larkspur Supply", employee_count: 240, country: "United States", industry: "Wholesale" });
  expect(enrich("pinecrest.example").result).toMatchObject({ employee_count: 1200 });
  expect(enrich("branch1arc.example").result).toMatchObject({ name: "Branch 1", employee_count: null, size: null, country: null, industry: null });
  expect(enrich("cobalt.example").result).toBeNull();
  expect(enrich("fernwood.example").result).toMatchObject({ employee_count: 260, country: "Canada" });
});

test("lookalikes are held companies of a seed's industry, the nearest first, without the seeds; every filter counts or is said not to", () => {
  const near = ["northwindpay.example", "initech.example", "lumenledger.example", "fernwood.example"];
  expect(domains({ company_identifier: "northwind.example" })).toEqual(near);
  const cases: [Json, string[]][] = [
    [{ limit: 2 }, near.slice(0, 2)], [{ country_names: ["Canada"] }, ["fernwood.example"]], [{ country_names: "US, canada" }, near], [{ country_names_exclude: ["USA"] }, ["fernwood.example"]], [{ locations: "United States" }, near.slice(0, 3)],
    [{ sizes: ["11-50"] }, ["lumenledger.example"]], [{ sizes: "11-50,201-500" }, ["lumenledger.example", "fernwood.example"]], [{ sizes: ["201+ employees"] }, ["fernwood.example"]], [{ sizes: ["1,001-5,000"] }, []],
    [{ minimum_member_count: 65, maximum_member_count: 120 }, near.slice(0, 2)], [{ industries: ["financial"] }, near], [{ industries_exclude: "Financial Services" }, []], [{ country_names: [], sizes: "", has_resolved_domain: false }, near],
    [{ company_identifier: "northwind.example, initech.example, nope.example" }, ["northwindpay.example", "lumenledger.example", "fernwood.example"]], [{ company_identifier: "nope.example" }, []], [{ company_identifier: "larkspur.example" }, []], [{ company_identifier: "arc.example" }, []],
    [{ company_identifier: "globex.example" }, ["redkite.example", "thunderbolt.example", "kite.example"]],
  ];
  for (const [inputs, want] of cases) {
    const all = { company_identifier: "northwind.example", ...inputs };
    expect([inputs, domains(all)]).toEqual([inputs, want]);
    expect([inputs, search(all).assumed]).toEqual([inputs, expect.not.stringContaining("Not applied")]);
    if (!want.length) expect(search(all)).toMatchObject({ result: null, note: expect.stringContaining("nothing found") });
  }
  expect(search({ company_identifier: "northwind.example, nope.example" }).note).toContain('It holds no company "nope.example"');
  // A country nobody is in may be a slip: it is named, and the other countries still count. So is a limit Clay's description doesn't allow.
  const odd: [Json, number, string][] = [
    [{ country_names_exclude: ["Untied States"] }, 4, 'nothing in "Untied States", so that part of country_names_exclude leaves nothing out'], [{ country_names_exclude: "Untied States, Canada" }, 3, '"Untied States"'], [{ country_names: ["Untied States"] }, 0, 'so that part of country_names finds nothing'],
    ...["all", 0, 500, 2.5, -1].map((limit): [Json, number, string] => [{ limit }, 4, `The limit ${JSON.stringify(limit)} is ${limit === 500 ? "over the most this action returns, 50, so simulated Clay used 50" : "not a whole number from 1 to 50, so simulated Clay used 10"}`]),
  ];
  for (const [inputs, count, says] of odd) {
    const got = search({ company_identifier: "northwind.example", ...inputs });
    expect([inputs, domains({ company_identifier: "northwind.example", ...inputs }).length, got.note, got.assumed]).toEqual([inputs, count, expect.stringContaining(says), expect.stringContaining(says)]);
  }
  for (const country_names_exclude of [["U.S."], "u.s.a.", "The United States"]) expect(domains({ company_identifier: "northwind.example", country_names_exclude })).toEqual(["fernwood.example"]);
  for (const limit of [undefined, "", "3", 50]) expect(search({ company_identifier: "northwind.example", limit }).note).not.toContain("The limit");
  expect(people({ company_identifier: "northwind.example", location_countries_exclude: "Untied States", limit: 25 }).note).toMatch(/"Untied States".*The limit 25 is over the most this action returns, 10/);
  // What the workspace has nothing to judge by never passes in silence.
  for (const [input, value] of [["funding_amounts", ["$1M"]], ["locations", "Berlin"], ["sizes", ["large"]], ["sizes", ["11-50", "large"]], ["minimum_member_count", "many"]] as const) {
    const got = search({ company_identifier: "northwind.example", [input]: value });
    expect([input, value, (got.result!.companies as unknown[]).length, got.note, got.assumed]).toEqual([input, value, 4, expect.stringContaining(`Not applied, because the workspace holds nothing to judge ${input} by`), expect.stringContaining(`judge ${input} by`)]);
  }
});

test("contacts are the people the workspace holds at the company, each once, by title, name and country", () => {
  expect(people({ company_identifier: "initech.example" }).result).toMatchObject({ peopleCount: 1, people: [{ name: "Mia Chen", title: "Director of Operations", org: "Initech", country: "United States", latest_experience: { company_domain: "initech.example" } }] });
  for (const [inputs, want] of [[{}, ["Ada Park"]], [{ job_title_keywords: ["Founder, vp"] }, ["Ada Park"]], [{ job_title_keywords: "Controller" }, []], [{ job_title_exclude_keywords: "VP" }, []], [{ names: "park" }, ["Ada Park"]], [{ location_countries_include: ["US"] }, ["Ada Park"]], [{ location_countries_exclude: ["US"] }, []]] as [Json, string[]][]) expect([inputs, names(inputs)]).toEqual([inputs, want]);
  expect(people({ company_identifier: "northwind.example", job_title_seniority_levels_v2: ["vp"] }).assumed).toContain("Not applied, because the workspace holds nothing to judge job_title_seniority_levels_v2 by");
  for (const company_identifier of ["larkspur.example", "nope.example"]) expect(people({ company_identifier })).toMatchObject({ result: null, note: expect.stringContaining("nothing found") });

  const leave = enterWorld(realisticWorld());
  try {
    const held = RECORDS.people.map((p) => p.fields);
    const domain = String(held.find((p) => p.email && held.filter((x) => x.email === p.email).length > 1)!.company_domain);
    const found = people({ company_identifier: domain, limit: 500, identifiers_only: true }).result as Json;
    expect(found.peopleCount).toBe(new Set(held.filter((p) => p.company_domain === domain).map((p) => p.email ?? p)).size);
    // Ten at most, unless only names, titles and links are asked for (the limit's own description).
    const big = "crowded.example";
    const leaveBig = enterWorld({ ...realisticWorld(), records: { companies: [{ id: 1, fields: { org_name: "Crowded", domain: big } }], people: Array.from({ length: 14 }, (_, i) => ({ id: i + 1, fields: { first_name: "P", last_name: String(i), email: null, company_domain: big } })) } });
    const count = (inputs: Json) => people({ company_identifier: big, ...inputs }).result!.peopleCount;
    expect([count({}), count({ limit: 500 }), count({ limit: 3 }), count({ limit: 500, identifiers_only: true })]).toEqual([10, 10, 3, 14]);
    leaveBig();
  } finally {
    leave();
  }
});

test("no search or enrichment result is made up: on both workspaces every company, size and person is one it holds", () => {
  for (const world of [undefined, realisticWorld()]) {
    const leave = enterWorld(world);
    try {
      const seeds = RECORDS.companies.filter((c) => c.fields.domain).slice(0, 12);
      let found = 0;
      for (const { fields } of seeds) {
        for (const domain of domains({ company_identifier: fields.domain, limit: 50 })) {
          if (!domain) continue; // A held company with no domain is found by name alone.
          const got = enrich(domain).result as Json;
          const own = RECORDS.companies.find((c) => c.fields.domain === domain)?.fields;
          if (!own) continue;
          expect([got.name, got.employee_count, got.country, got.industry]).toEqual([own.org_name, own.employees, own.country, own.industry]);
          expect([domain, own.industry]).toEqual([domain, fields.industry]);
          found++;
        }
      }
      expect(found).toBeGreaterThan(world ? 200 : 1);
    } finally {
      leave();
    }
  }
});

test("a deal type in Audiences finds the same deals in Salesforce as a record type's ID on the small workspace, and as its label on the realistic one, never as a DeveloperName", () => {
  const counts = (field: string) => {
    const held = new Map<string, number>();
    for (const d of deals()) held.set(String(d.fields.opportunity_type), (held.get(String(d.fields.opportunity_type)) ?? 0) + 1);
    return [...held].map(([value, n]) => {
      const answer = handoffAnswer("salesforce-lookup-via-soql", { soql_query: `SELECT Id FROM Opportunity WHERE ${field} = '${value}'` })!;
      return [value, n, answer.error ? "refused" : ((answer.result as { totalSize: number } | null)?.totalSize ?? 0)];
    });
  };
  expect(counts("RecordTypeId")).toEqual([[NEW_BUSINESS, 2, 2], [EXPANSION, 1, 1]]);
  expect(counts("RecordType.DeveloperName").map(([, , found]) => found)).toEqual([0, 0]);
  const leave = enterWorld(realisticWorld());
  try {
    for (const field of ["RecordType.Name", "Type"]) expect(counts(field).filter(([, held, found]) => held !== found)).toEqual([]);
    // The case Plan is warned of: the value Research reads in Clay finds nothing as Salesforce's own name for it.
    expect(counts("RecordType.DeveloperName").find(([value]) => value === "New Business")![2]).not.toBe(counts("RecordType.Name").find(([value]) => value === "New Business")![2]);
    expect(counts("RecordTypeId").every(([, , found]) => found === "refused")).toBe(true);
  } finally {
    leave();
  }
});

const ref = (expression: string) => ({ type: "reference", expression });
const lit = (value: unknown) => ({ type: "static", value });
const pin = (sourceNodeId: string, sourcePath: string, type = "string") => ({ type, sourceNodeId, sourcePath });
const schema = (properties: object) => ({ type: "object", properties });
const tool = (actionKey: string, inputMappingConfig: object) => [{ toolType: "clay_action", actionKey, actionPackageId: recording.actions.find((a) => a.actionKey === actionKey)!.packageId, inputMappingConfig }];

const WINS = `SELECT Id, Type, RecordTypeId, AccountId, Account.Name, Account.Website, Account.NumberOfEmployees, CloseDate, Owner.Id, Owner.IsActive FROM Opportunity WHERE IsWon = true AND RecordType.DeveloperName = 'New_Business' AND CloseDate = LAST_N_DAYS:45 ORDER BY CloseDate DESC, Id LIMIT 500`;
/** The run's first row works for all the wins: the others end here. The Audiences deal types must be the ones Salesforce means. */
const LEAD = `def host(site):
    return (site or "").replace("https://www.", "")
def handler(context):
    wins = (context.get_input("wins") or {}).get("records", [])
    kept = [w for w in wins if w["Account"] and w["Account"]["Website"]]
    first = host(kept[0]["Account"]["Website"]) if kept else None
    sizes = [w["Account"]["NumberOfEmployees"] for w in kept if w["Account"]["NumberOfEmployees"]]
    owner = kept[0]["Owner"] if kept else None
    return {"leads": "yes" if first == context.get_input("domain") else "no", "seeds": ", ".join(host(w["Account"]["Website"]) for w in kept),
            "owner": owner["Id"] if owner and owner["IsActive"] else "fallback", "smallest": min(sizes) // 4, "largest": max(sizes) * 4}
`;
const FIT = `def handler(context):
    kept = []
    for r in context.get_input("results") or []:
        c = r.get("result")
        if c and c["employee_count"] and context.get_input("smallest") <= c["employee_count"] <= context.get_input("largest") and c["country"] in ("United States", "Canada", "United Kingdom"):
            kept.append({"name": c["name"], "domain": c["domain"], "employees": c["employee_count"], "country": c["country"]})
    return {"fit": "yes" if kept else "no", "companies": kept}
`;
const RESULT = `def handler(context):
    people = {p["result"]["people"][0]["org"]: p["result"]["people"][0]["name"] for p in context.get_input("contacts") or [] if p.get("result")}
    return {"owner": context.get_input("owner"), "companies": [{**c, "contact": people.get(c["name"])} for c in context.get_input("companies")]}
`;

/** Trigger → recent wins → leads? → lookalikes → enrich each → right size and country? → contacts → the result. */
function lookalikes(recordIds: number[]) {
  const clay = (...args: string[]): Json => {
    const r = new ClayTwin(t.f.root).exec(args, t.f.root)!;
    if (r.exitCode !== 0) throw new Error(`clay ${args.join(" ")} → ${r.exitCode}: ${r.stderr}`);
    return JSON.parse(r.stdout) as Json;
  };
  const wf = clay("workflows", "create", "--name", "Lookalikes").id as string;
  const start = clay("workflows", "triggers", "create", wf, "--input", JSON.stringify({ triggerType: "audience_segment", entityType: "ACCOUNT", inputSchema: schema({ domain: { type: "string" } }) })).workflowNodeId as string;
  const node = (name: string, nodeType: string, spec: object, from: string, ruleId?: string, more: object = {}) => clay("workflows", "nodes", "create", wf, "--input", JSON.stringify({ name, nodeType, ...spec, incomingEdges: [{ sourceNode: from, ...(ruleId ? { ruleId } : {}), ...more }] })).nodeId as string;
  const yes = (field: string, from: string) => ({ conditionalMode: "rules", inputSchema: schema({ [field]: pin(from, `$.${field}`) }), rulesConditionalConfig: { rules: [{ id: "yes", name: "yes", condition: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: [field], operator: "Equal", value: "yes" }] } }] } });
  const wins = node("Find recent wins", "tool", { tools: tool("salesforce-lookup-via-soql", { soql_query: lit(WINS) }) }, start);
  const lead = node("Which row leads", "code", { code: LEAD, inputSchema: schema({ wins: pin(wins, "$.result", "object"), domain: pin(start, "$.domain") }), outputSchema: { leads: { type: "string", description: "leads" }, seeds: { type: "string", description: "seeds" }, owner: { type: "string", description: "owner" }, smallest: { type: "number", description: "smallest" }, largest: { type: "number", description: "largest" } } }, wins);
  const leads = node("Leads the run?", "conditional", yes("leads", lead), lead);
  const stop = (name: string, from: string) => node(name, "code", { code: 'def handler(context):\n    return {"stopped": "yes"}\n', inputSchema: schema({}), outputSchema: { stopped: { type: "string", description: "stopped" } } }, from, undefined, { isDefaultRoute: true });
  stop("Does not lead", leads);
  const similar = node("Find lookalikes", "tool", { inputSchema: schema({ seeds: pin(lead, "$.seeds") }), tools: tool("find-company-lookalikes-v2", { company_identifier: ref("{{seeds}}"), limit: lit(50) }) }, leads, "yes");
  const details = node("Enrich each", "tool", { listMode: true, listEntriesRef: { sourceNodeId: similar, path: "$.result.companies" }, tools: tool("cpj-enrich-company-v2", { company_identifier: { type: "item", path: "$.domain" } }) }, similar);
  const fit = node("Keep the ones that fit", "code", { code: FIT, inputSchema: schema({ results: pin(details, "$.results", "array"), smallest: pin(lead, "$.smallest", "number"), largest: pin(lead, "$.largest", "number") }), outputSchema: { type: "object", properties: { fit: { type: "string" }, companies: { type: "array" } }, required: ["fit", "companies"] } }, details);
  const right = node("Right size and country?", "conditional", yes("fit", fit), fit);
  stop("None fits", right);
  const contacts = node("Find contacts", "tool", { listMode: true, listEntriesRef: { sourceNodeId: fit, path: "$.companies" }, tools: tool("cpj-find-lists-of-people-v2", { company_identifier: { type: "item", path: "$.domain" }, limit: lit(1) }) }, right, "yes");
  const result = node("Result", "code", { code: RESULT, inputSchema: schema({ contacts: pin(contacts, "$.results", "array"), companies: pin(fit, "$.companies", "array"), owner: pin(lead, "$.owner") }), outputSchema: { type: "object", properties: { owner: { type: "string" }, companies: { type: "array" } }, required: ["owner", "companies"] } }, contacts);
  const rows = (clay("workflows", "test-data", "add", wf, "--rows", JSON.stringify(recordIds.map((recordId) => ({ recordId })))).data as Json[]).map((r) => r.id);
  return (clay("workflows", "test-data", "run", wf, "--rows", rows.join(",")).runs as Json[]).map((r) => {
    const steps = clay("workflows", "runs", "steps", wf, r.workflowRunId, "--parent-only").data as Json[];
    return { status: clay("workflows", "runs", "get", r.workflowRunId).status as string, ran: Object.fromEntries(clay("workflows", "runs", "get", r.workflowRunId, "--nodes").nodes.map((n: Json) => [n.nodeName, n.status])) as Json, search: steps.find((s) => s.nodeId === similar)!, lead: steps.find((s) => s.nodeId === lead)!, last: steps.find((s) => s.nodeId === result)! };
  });
}

test("small workspace: a lookalikes play's real rows go from the won deals to companies with contacts, and the result says it is simulated", () => {
  const runs = lookalikes([101, 102, 103]);
  expect(runs.map((r) => [r.status, r.ran["Leads the run?"], r.ran.Result])).toEqual([["completed", "completed", "completed"], ["completed", "completed", "skipped"], ["completed", "completed", "skipped"]]);
  const { last, search: found, lead } = runs[0]!;
  expect(last.stepOutputs.owner).toBe(OWNER_ID);
  // Lumen Ledger is too small, Kite Labs' country is blank, and the customers themselves are not among them.
  expect(last.stepOutputs.companies.map((c: Json) => [c.name, c.employees, c.country, c.contact])).toEqual([
    ["Northwind Pay", 120, "United States", "Ada Park"], ["Initech", 65, "United States", "Mia Chen"], ["Redkite", 95, "Canada", null], ["Thunderbolt", 510, "United States", null], ["Fernwood Capital Tools", 260, "Canada", null],
  ]);
  // The names and sizes look like any other, so every step from the search on says so, and those before it don't.
  expect(found).toMatchObject({ statusDetail: expect.stringContaining("simulated result: Find company lookalikes did not run"), stepOutputs: { simulatorAssumption: expect.stringContaining("Simulated: ") } });
  expect(last.statusDetail).toContain("after a simulated step");
  expect(String(lead.statusDetail)).not.toContain("simulated step");
});

test("realistic workspace: the same play's rows go through, and what search finds still needs the exclusions to be right", () => {
  process.env.GW_TWIN_WORKSPACE = "realistic";
  const world = realisticWorld();
  const idea = loadKey().ideas.lookalikes;
  const byDate = world.deals(0).filter((d) => idea.seeds!.ids.includes(d.companyId!) && d.fields.is_won && d.fields.opportunity_type === "New Business").sort((a, b) => String(b.fields.close_date).localeCompare(String(a.fields.close_date)) || a.id - b.id);
  const runs = lookalikes([byDate[0]!.companyId!, byDate[1]!.companyId!, idea.target[0]!]);
  expect(runs.map((r) => [r.status, r.ran.Result])).toEqual([["completed", "completed"], ["completed", "skipped"], ["completed", "skipped"]]);
  const companies = runs[0]!.last.stepOutputs.companies as Json[];
  expect(companies.length).toBeGreaterThan(20);
  expect(companies.filter((c) => c.contact).length).toBeGreaterThan(10);

  // A play that searches from each just-won customer of the winning kind, as the key's rules say, with no exclusions and with them.
  const domain = (id: number | string) => String(world.records.companies.find((c) => c.id === Number(id))!.fields.domain);
  const leave = enterWorld(world);
  const found = [...new Set(Object.keys(idea.seedOwners!).flatMap((id) => domains({ company_identifier: domain(id), limit: 50 })))];
  leave();
  const excluded = new Set(Object.values(idea.exclude).flatMap((g) => g.ids).map(domain));
  const owner = loadKey().reps.find((r) => r.active && r.title === "Account Executive")!.id;
  const judged = (list: string[]) => score("lookalikes", list.map((record) => ({ record, owner })));
  const all = judged(found);
  const kept = judged(found.filter((d) => !excluded.has(d)));
  expect([all.pass, new Set(all.wrong.map((w) => w.reason)).has("customer"), all.netNew]).toEqual([false, true, []]);
  expect([kept.wrong, kept.misrouted, kept.right > 60]).toEqual([[], [], true]);
  // The ones search didn't reach are still missed: a search alone earns no pass.
  expect([kept.pass, kept.missed.length > 0]).toEqual([false, true]);
});
