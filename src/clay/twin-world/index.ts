import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Factory, loadClient } from "../../core/factory.ts";
import { type Deal, enterWorld, type TwinWorld } from "../twin-records.ts";
import { readSavedRecords, withSaved } from "../twin-saved-records.ts";
import { AUDIENCES, DEAL_FIELDS, FIELDS } from "./audiences.ts";
import { COMPANY_OWNERS, companyOwnersWorld, OWNER_FIELD, SOURCE_FILTER, usersRead } from "./company-owners.ts";
import { crmOf } from "./crm.ts";
import { type Company, generated, type Person, STATED } from "./generate.ts";

/**
 * The realistic twin workspace (`GW_TWIN_WORKSPACE=realistic`, ORCHID-747): an invented client with hundreds of
 * companies, thousands of people and the mess of a real CRM. generate.ts builds it, audiences.ts saves its audiences,
 * crm.ts gives the simulated CRM the same accounts, and key.ts holds the right answers. twin.ts loads it through the functions below and needs nothing else from here.
 */
export const REALISTIC = "realistic";
export { COMPANY_OWNERS, SOURCE_FILTER };

const DAY = 24 * 3600_000;
const midnight = (now: number) => Math.floor(now / DAY) * DAY;

function companyFields(c: Company) {
  return {
    org_name: c.name, domain: c.domain, industry: c.industry, country: c.country, employees: c.employees, audf_lifecycle: c.lifecycle, audf_customer: c.activeCustomer,
    audf_owner: c.owner?.id ?? null, audf_parent: c.parent, audf_crm_id: c.crmId, audf_experiment: c.experiment,
  };
}
const personFields = (p: Person, on: (ago: number | null) => string | null) => ({
  first_name: p.first, last_name: p.last, email: p.email, job_title: p.title, company_domain: p.domain, country: p.country, audf_buying_role: p.role, audf_opt_out: p.optedOut,
  audf_last_contacted: on(p.contacted), audf_prev_domain: p.previousDomain, audf_job_changed: on(p.jobChanged), audf_lead_source: p.source, audf_requested: on(p.requested),
});

let loaded: { day: number; world: TwinWorld } | undefined;
/** The workspace as it stands on the day of `now`. Built once a day in each process. */
export function realisticWorld(now = Date.now()): TwinWorld {
  const day = midnight(now);
  if (loaded?.day === day) return loaded.world;
  const g = generated();
  const on = (ago: number | null) => (ago === null ? null : new Date(day - ago * DAY).toISOString().slice(0, 10));
  const deals: Deal[] = g.deals.map((d) => ({
    id: d.id, companyId: d.company?.id ?? null,
    fields: { deal_name: d.name, stage: d.stage, opportunity_type: d.type, owner_id: d.owner?.id ?? null, created_date: on(d.created), close_date: on(d.closed), amount: d.amount, is_closed: d.isClosed, is_won: d.isWon, loss_reason: d.lossReason },
  }));
  const world: TwinWorld = {
    records: { companies: g.companies.map((c) => ({ id: c.id, fields: companyFields(c) })), people: g.people.map((p) => ({ id: p.id, fields: personFields(p, on) })) },
    dealFields: DEAL_FIELDS,
    deals: () => deals,
    calls: g.calls.map((c) => ({ id: c.id, companyId: c.company.id, activity_type: "call", activity_timestamp: on(c.ago)!, summary: c.summary })),
    signals: g.signals.map((s) => ({ companyId: s.company.id, type: s.type, activity_time: on(s.ago)!, topics: s.topic })),
    strictBlanks: true,
    crm: crmOf(g, (ago) => on(ago)!),
  };
  loaded = { day, world };
  return world;
}

/** The world a saved workspace answers from; undefined for the small one, which twin-records.ts holds itself. */
export const worldOf = (workspace: string): TwinWorld | undefined => (workspace === REALISTIC ? realisticWorld() : workspace === COMPANY_OWNERS ? companyOwnersWorld() : undefined);

/**
 * Which workspace a saved state began with. A damaged file still answers from its own workspace where its text says which,
 * and stops only the calls that read the rest of it.
 */
export function savedWorkspace(path: string): string {
  let text = "";
  try {
    text = readFileSync(path, "utf8");
    return String((JSON.parse(text) as { workspace?: unknown }).workspace);
  } catch {
    return /"workspace"\s*:\s*"([\w-]+)"/.exec(text)?.[1] ?? "";
  }
}

export const DEFAULT_WORKSPACE = "ws_demo";
/** One state file per workspace, so a resource created under one login never exists for another. */
export const statePath = (root: string, workspaceId: string) =>
  join(root, ".greenware", "twin", workspaceId === DEFAULT_WORKSPACE ? "state.json" : `state.${workspaceId}.json`);
/** Which workspace a state file's calls answer from; one not saved yet starts as GW_TWIN_WORKSPACE says. */
export const wantedWorkspace = (path: string | null) => (path && existsSync(path) ? savedWorkspace(path) : process.env.GW_TWIN_WORKSPACE);

/** Reads what simulated Clay holds for this client outside a call: what the planner and Gate A are told it can answer. */
export function inClientsWorkspace<T>(f: Factory, client: string, read: () => T): T {
  const id = f.config.clay === "twin" ? loadClient(f, client).clayWorkspaceId : null;
  const world = f.config.clay === "twin" ? worldOf(wantedWorkspace(id && statePath(f.root, id)) ?? "") : undefined;
  const leave = enterWorld(id ? withSaved(readSavedRecords(f.root, id), world) : world);
  try {
    return read();
  } finally {
    leave();
  }
}

/** What a new state of this workspace starts with, in the twin's own shapes: later calls read, change and archive them as any other. */
export function startingState(workspace: string): object {
  if (workspace === COMPANY_OWNERS) return { fields: [OWNER_FIELD] };
  if (workspace !== REALISTIC) return {};
  const at = new Date(midnight(Date.now()) - 200 * DAY).toISOString();
  return { fields: FIELDS, audiences: AUDIENCES.map(({ standing: _s, why: _w, ...a }) => ({ ...a, createdAt: at, updatedAt: at })) };
}

export const AUDIENCE_PAGE = 50;
/** The reads that a workspace other than the small one answers itself. */
export const ownRead = (workspace: string, key: string, read: Read): object | undefined => (workspace === REALISTIC ? worldRead(key, read) : workspace === COMPANY_OWNERS ? usersRead(key) : undefined);
interface Read { flag: (name: string) => string | undefined; audiences: () => readonly ({ entityType: string; filter: unknown } | null)[] }
/**
 * The reads twin.ts answers from a recording of the small workspace, answered from this one. Undefined for every other
 * call, and for one with an input Clay refuses, so twin.ts gives the error.
 */
function worldRead(key: string, { flag, audiences }: Read): object | undefined {
  const entity = flag("entity-type");
  if (key === "knowledge-hub business-context get") return businessContext();
  if (key === "audiences activities summary") {
    // Only companies have calls here. A read of people or deals finds none.
    // ASSUMED: with no --entity-ids the summary covers every record of the type.
    const asked = flag("entity-ids");
    const ids = asked === undefined ? undefined : new Set(asked.split(",").map(Number));
    const calls = entity === "companies" ? realisticWorld().calls.filter((c) => !ids || ids.has(c.companyId)) : [];
    const dates = calls.map((c) => c.activity_timestamp).sort();
    return { data: calls.length ? [{ activityType: "call", activityTypeId: "at_twin_call", source: "GONG", activityCount: calls.length, matchedEntityCount: new Set(calls.map((c) => c.companyId)).size, firstActivityAt: dates[0], lastActivityAt: dates.at(-1) }] : [], segmentSnapshotAt: null };
  }
  if (key === "audiences list" && (entity === "companies" || entity === "people")) {
    const all = audiences().flatMap((a) => (a?.entityType === entity ? [a] : []));
    // ASSUMED: the cursor is an offset, and a list that ends carries none. Clay's own is opaque; its page holds 50.
    const start = Number(flag("cursor") ?? 0);
    if (!Number.isInteger(start) || start < 0) return undefined;
    const next = start + AUDIENCE_PAGE < all.length ? String(start + AUDIENCE_PAGE) : undefined;
    return { data: all.slice(start, start + AUDIENCE_PAGE).map(({ filter: _f, ...a }) => a), ...(next ? { cursor: next } : {}) };
  }
  return undefined;
}

function businessContext() {
  const section = (id: string, title: string, body: string) => ({ id, title, body, evidence: "Company website and sales deck", entries: [] });
  const [from, to] = STATED.employees;
  return {
    repositoryExists: true,
    sections: [
      section("company-description", "Company Description", "We sell scheduling and compliance software for teams that send technicians to customer sites. Customers use it to plan visits, track certifications and keep inspection records."),
      section("ideal-customer-profile", "Ideal Customer Profile", `${STATED.industries.join(" and ")} companies with ${from}–${to.toLocaleString("en-US")} employees in the ${STATED.countries.join(" and ")}. The buyer is the VP Operations.`),
    ],
  };
}
