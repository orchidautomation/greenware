import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decide, decisionLog } from "../src/core/decisions.ts";
import { clientDir } from "../src/core/factory.ts";
import { loadFieldMap, proposeFieldMap } from "../src/core/fields.ts";
import { onboardClient } from "../src/core/onboard.ts";
import { resolveResearchProposal } from "../src/cli/client-setup.ts";
import { clientReadiness } from "../src/core/readiness.ts";
import { FIELD_FACTS } from "./field-facts.ts";
import { type TempFactory, tempFactory, wsFacts } from "./helpers.ts";

// ORCHID-286: a person maps each client's own fields once, with `gw client decide <id> fields.<concept>`.
let t: TempFactory;
afterEach(() => t?.cleanup());

function factory(): TempFactory {
  t = tempFactory();
  writeFileSync(join(clientDir(t.f, "acme"), "workspace.json"), JSON.stringify(wsFacts({ collectedAt: new Date().toISOString(), fields: FIELD_FACTS })));
  return t;
}

const file = () => join(clientDir(t.f, "acme"), "fields.yaml");
const item = () => clientReadiness(t.f, "acme").items.find((i) => i.key === "fields")!;

function gw(env: Record<string, string>, ...args: string[]) {
  const r = Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli/main.ts"), ...args], {
    env: { ...process.env, GW_HOME: t.f.root, GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", GW_STAGE: "", GW_PLAY: "", ...env },
  });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

test("decide takes no field from the workspace the client was pinned to before", () => {
  factory();
  const path = join(clientDir(t.f, "acme"), "workspace.json");
  const map = () => decide(t.f, "acme", { key: "fields.icp_score", value: "f_fit_score", by: "sam" });
  for (const [workspaceId, why] of [["ws_old", "it was read from another Clay workspace than the client is pinned to now"], [null, "it doesn't say which Clay workspace it was read from"]] as const) {
    writeFileSync(path, JSON.stringify(wsFacts({ workspaceId, fields: FIELD_FACTS })));
    expect(map).toThrow(`gw can't look up a field for acme in its workspace.json: ${why}. Run gw client refresh acme, then decide again.`);
    expect(loadFieldMap(t.f, "acme")).toEqual({});
    // That there is no such field needs no look at Clay.
    decide(t.f, "acme", { key: "fields.do_not_contact", value: "none", by: "sam" });
    rmSync(file());
  }
  writeFileSync(path, JSON.stringify(wsFacts({ fields: FIELD_FACTS })));
  map();
  expect(loadFieldMap(t.f, "acme").icp_score).toMatchObject({ id: "f_fit_score" });
});

test("decide maps a field by name, read-only by default, in fields.yaml and not the decision log", () => {
  factory();
  decide(t.f, "acme", { key: "fields.icp_score", value: "fit score (salesforce)", by: "sam" });
  expect(loadFieldMap(t.f, "acme").icp_score).toMatchObject({ entityType: "companies", id: "f_fit_score", name: "Fit Score (Salesforce)", dataType: "number", writable: false, by: "sam" });
  expect(readFileSync(file(), "utf8")).toContain("id: f_fit_score");
  expect(decisionLog(t.f, "acme")).toEqual([]);
  // Deciding again replaces the entry; --writable and an id both work.
  decide(t.f, "acme", { key: "fields.icp_score", value: "f_fit_score", writable: true, by: "sam" });
  expect(loadFieldMap(t.f, "acme").icp_score).toMatchObject({ writable: true });
});

test("decide refuses what it can't resolve, and writes nothing", () => {
  factory();
  expect(() => decide(t.f, "acme", { key: "fields.icp_score", value: "Fit Rating" })).toThrow(/no field "Fit Rating".*Close matches: "Fit Score \(Salesforce\)".*gw client refresh acme/s);
  expect(() => decide(t.f, "acme", { key: "fields.owner", value: "Account Owner" })).toThrow(/--entity companies\|people/);
  expect(() => decide(t.f, "acme", { key: "fields.tier", value: "[GREENWARE] Play Status" })).toThrow(/Greenware created/);
  expect(() => decide(t.f, "acme", { key: "fields.icp_score.old", value: "f_fit_score" })).toThrow(/fields.<concept>/);
  expect(() => decide(t.f, "acme", { key: "outreach.sequencer", value: "instantly", writable: true })).toThrow(/apply only to a fields/);
  expect(existsSync(file())).toBe(false);
  decide(t.f, "acme", { key: "fields.icp_score", value: "Fit Score (Salesforce)" });
  expect(() => decide(t.f, "acme", { key: "fields.tier", value: "Fit Score (Salesforce)" })).toThrow(/already mapped as fields.icp_score/);
});

test("a play stage can't change the map", () => {
  factory();
  process.env.GW_STAGE = "plan";
  try {
    expect(() => decide(t.f, "acme", { key: "fields.icp_score", value: "f_fit_score" })).toThrow(/needs a person at the terminal/);
  } finally {
    delete process.env.GW_STAGE;
  }
  expect(existsSync(file())).toBe(false);
});

test("an unreadable fields.yaml is reported, never read as empty", () => {
  factory();
  writeFileSync(file(), "fields:\n  tier:\n    name: Account Tier\n");
  expect(() => loadFieldMap(t.f, "acme")).toThrow(/fields.yaml can't be read: fields.tier/);
  expect(item()).toMatchObject({ state: "pending" });
});

test("status lists the map and the common concepts still unmapped, and flags a renamed or deleted field", () => {
  factory();
  expect(item()).toMatchObject({ state: "missing", required: false, next: 'gw client decide acme fields.icp_score "Fit Score (Salesforce)"' });
  decide(t.f, "acme", { key: "fields.icp_score", value: "f_fit_score" });
  decide(t.f, "acme", { key: "fields.tier", value: "none" });
  expect(item().detail).toBe("1 of 6 common concepts mapped, 1 with no field · unmapped: owner, lifecycle_stage, customer, do_not_contact");
  for (const [concept, value] of [["owner", "f_owner_co"], ["lifecycle_stage", "none"], ["customer", "none"], ["do_not_contact", "none"]] as const) {
    decide(t.f, "acme", { key: `fields.${concept}`, value });
  }
  expect(item()).toMatchObject({ state: "done" });
  const renamed = { ...FIELD_FACTS, companies: FIELD_FACTS.companies.map((f) => (f.id === "f_fit_score" ? { ...f, name: "Fit Score v2" } : f)) };
  writeFileSync(join(clientDir(t.f, "acme"), "workspace.json"), JSON.stringify(wsFacts({ fields: renamed })));
  expect(item()).toMatchObject({ state: "pending" });
  expect(item().detail).toContain('fields.icp_score: "Fit Score (Salesforce)" is now named "Fit Score v2"');
});

test("the CLI records --writable and --entity, and status prints the map in text and JSON", () => {
  factory();
  expect(gw({}, "client", "decide", "acme", "fields.icp_score", "Fit Score (Salesforce)").out).toContain("acme fields.icp_score → Fit Score (Salesforce) (companies, f_fit_score, number, read-only)");
  expect(gw({}, "client", "decide", "acme", "fields.owner", "Account Owner", "--entity", "companies", "--writable").out).toContain("(companies, f_owner_co, text, writable)");
  expect(gw({ GW_PLAY: "acme/x" }, "client", "decide", "acme", "fields.tier", "none").code).not.toBe(0);
  const text = gw({}, "client", "status", "acme").out;
  expect(text).toContain("Field map (clients/acme/fields.yaml)");
  expect(text).toMatch(/\n  unmapped: tier, lifecycle_stage, customer, do_not_contact\n/);
  const json = JSON.parse(gw({}, "client", "status", "acme", "--json").out) as { data?: { fieldMap: unknown }; fieldMap?: unknown };
  expect((json.data ?? json).fieldMap).toMatchObject({ mapped: { owner: { id: "f_owner_co", writable: true } }, unmapped: ["tier", "lifecycle_stage", "customer", "do_not_contact"] });
});

test("onboarding proposes the fields it can prove, and only a person's accept records them", async () => {
  t = tempFactory();
  const r = await onboardClient(t.f, "acme", { domain: "acme.example" });
  expect(r.proposedFields).toEqual(["customer → Active Customer (companies, audf_customer, boolean, read-only)"]);
  const proposal = join(clientDir(t.f, "acme"), "fields.proposed.yaml");
  expect(existsSync(proposal)).toBe(true);
  expect(loadFieldMap(t.f, "acme")).toEqual({});
  expect(item()).toMatchObject({ state: "pending", next: "gw client research acme --accept-proposal", needsHuman: true });

  process.env.GW_STAGE = "research";
  try {
    expect(() => resolveResearchProposal(t.f, "acme", "accept")).toThrow(/needs a person at the terminal/);
  } finally {
    delete process.env.GW_STAGE;
  }
  expect(resolveResearchProposal(t.f, "acme", "accept").join("\n")).toContain("customer → Active Customer");
  expect(loadFieldMap(t.f, "acme").customer).toMatchObject({ id: "audf_customer", writable: false });
  expect(existsSync(proposal)).toBe(false);
});

test("a proposal drops unknown, Greenware-made and already decided fields, and discard leaves the map alone", () => {
  factory();
  decide(t.f, "acme", { key: "fields.tier", value: "none" });
  const agent = join(t.f.root, "fields.json");
  const facts = join(t.f.root, "audience-fields.json");
  writeFileSync(facts, JSON.stringify({ fields: FIELD_FACTS }));
  writeFileSync(agent, JSON.stringify({ fields: {
    tier: { entityType: "companies", id: "f_tier" },
    icp_score: { entityType: "companies", id: "f_invented" },
    lifecycle_stage: { entityType: "companies", id: "f_gw_status" },
    owner: { entityType: "companies", id: "f_owner_co" },
  } }));
  expect(proposeFieldMap(t.f, "acme", agent, facts)).toEqual(["owner → Account Owner (companies, f_owner_co, text, read-only)"]);
  expect(resolveResearchProposal(t.f, "acme", "discard")).toEqual(["discarded fields.proposed.yaml; fields.yaml is unchanged"]);
  expect(loadFieldMap(t.f, "acme")).toEqual({ tier: expect.objectContaining({ none: expect.any(String) }) });
  // A fields.json that isn't one is skipped with a note, never fatal.
  writeFileSync(agent, "not json");
  const notes: string[] = [];
  expect(proposeFieldMap(t.f, "acme", agent, facts, (m) => notes.push(m))).toEqual([]);
  expect(notes.join()).toContain("was not valid and was skipped");
});
