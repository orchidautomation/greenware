/**
 * A client's Clay as real ones look (ORCHID-746): several audiences called "customers" that disagree, one named for
 * recent wins that holds every company, and tests, controls and drafts between them. Every name and record is invented.
 * A live-mode factory reads it through a fake `clay` that can only read; `edit` changes it as somebody in Clay would.
 */
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import known from "../src/clay/commands.json" with { type: "json" };

export interface FakeWorkspace {
  audiences: { id: string; name: string; entityType: "companies" | "people"; filter: unknown; updatedAt: string }[];
  fields: Record<string, { id: string; name: string; dataType: string }[]>;
  records: Record<"companies" | "people", { id: number; fields: Record<string, unknown>; deals?: Record<string, unknown>[] }[]>;
  tables?: { id: string; name: string; rows: number; columns: string[] }[];
  noAudiences?: boolean;
  down?: boolean;
  /** Every call that has one of these in it fails, as when Clay is busy. */
  fails?: string[];
  /** Fields that give no values, whatever their type. */
  unlisted?: string[];
  /** Fields that are listed, and that Clay refuses in every filter. */
  refuses?: string[];
  /** What Clay answers every call that has `to` in it: its exit code and its words. */
  answers?: { to: string; exit: number; code: string; message: string }[];
  /** Every call that has `to` in it takes this long. */
  waits?: { to: string; ms: number }[];
  /** How many counts Clay takes at once: with more under way each fails, as live Clay did with five. */
  countsAtOnce?: number;
  /** How Clay takes a condition that asks whether a value "isn't null", where it isn't as "is filled in". */
  notNull?: "refused" | "nobody";
}

const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
const T0 = "2026-12-01T00:00:00.000Z";
export const company = (id: string, operator: string, value?: unknown, timeUnit?: string) => ({ type: "BinOp", key: id, dataPath: ["account_entity_field_values", "field", id], operator, ...(value === undefined ? {} : { value }), ...(timeUnit ? { timeUnit } : {}), entityType: "ACCOUNT" });
export const person = (id: string, operator: string, value?: unknown) => ({ type: "BinOp", key: id, dataPath: ["contact_entity_field_values", "field", id], operator, ...(value === undefined ? {} : { value }), entityType: "CONTACT" });
export const deal = (id: string, operator: string, value?: unknown, timeUnit?: string) => ({ type: "BinOp", key: id, dataPath: ["opportunity", "field", id], operator, ...(value === undefined ? {} : { value }), ...(timeUnit ? { timeUnit } : {}), entityType: "CUSTOM" });
export const and = (...items: unknown[]) => ({ type: "GroupOp", combinationMode: "And", items });
export const aud = (id: string, name: string, filter: unknown, entityType: "companies" | "people" = "companies") => ({ id: `audseg_${id}`, name, entityType, filter, updatedAt: T0 });

const won = (days: number) => ({ is_closed: true, is_won: true, close_date: ago(days) });
const lost = (days: number) => ({ is_closed: true, is_won: false, close_date: ago(days) });
const open = { is_closed: false, is_won: false, close_date: ago(-30) };

/**
 * 30 companies. 1-8 are customers now; 9 and 10 bought once and left; 1-3 and 9 won in the last month and 10 in the last year; 11-13 have an open deal;
 * 8, 13, 14 and 15 lost one; tier A is 5-20.
 */
export function messyWorkspace(over: Partial<FakeWorkspace> = {}): FakeWorkspace {
  const deals: Record<number, Record<string, unknown>[]> = { 14: [lost(40)], 15: [lost(200)] };
  for (const id of [1, 2, 3, 9]) deals[id] = [won(20)];
  for (const id of [4, 5, 6, 7, 8]) deals[id] = [won(400)];
  deals[10] = [won(200)];
  deals[8]!.push(lost(300));
  for (const id of [11, 12, 13]) deals[id] = [open];
  deals[13]!.push(lost(90));
  return {
    fields: {
      companies: [{ id: "org_name", name: "Company Name", dataType: "text" }, { id: "audf_cust", name: "Active Customer", dataType: "boolean" }, { id: "audf_tier", name: "ICP Tier", dataType: "text" }, { id: "audf_region", name: "Region", dataType: "text" }, { id: "audf_arm", name: "Experiment Group", dataType: "text" }],
      people: [{ id: "email", name: "Email", dataType: "text" }, { id: "audf_dnc", name: "Do Not Contact", dataType: "boolean" }, { id: "audf_last", name: "Last Contacted", dataType: "date" }],
      deals: [{ id: "is_won", name: "Is Won", dataType: "boolean" }, { id: "is_closed", name: "Is Closed", dataType: "boolean" }, { id: "close_date", name: "Close Date", dataType: "date" }],
    },
    records: {
      companies: Array.from({ length: 30 }, (_, i) => ({ id: i + 1, fields: { org_name: `Example ${i + 1}`, audf_cust: i + 1 <= 8, audf_tier: i + 1 >= 5 && i + 1 <= 20 ? "A" : "C", audf_region: i % 2 ? "EU" : "US" }, deals: deals[i + 1] ?? [] })),
      people: Array.from({ length: 40 }, (_, i) => ({ id: i + 1, fields: { full_name: `Person ${i + 1}`, email: `p${i + 1}@example.com`, audf_dnc: i < 4, audf_last: ago(i < 10 ? 5 : 90) } })),
    },
    audiences: [
      aud("cust", "Customers", and(company("audf_cust", "True"))),
      aud("custwon", "All customers", and(deal("is_won", "True"))),
      aud("custeu", "Customers EU", and(company("audf_cust", "True"), company("audf_region", "Equal", "EU"))),
      aud("custdup", "Current clients", and(company("audf_cust", "True"))),
      aud("wins", "Closed-won last 45d", and()),
      aud("wins30", "Fresh logos", and(deal("is_won", "True"), deal("close_date", "WithinLast", 30, "day"))),
      aud("winsyear", "New logos last 90 days", and(deal("is_won", "True"), deal("close_date", "WithinLast", 365, "day"))),
      aud("custus", "US accounts won", and(deal("is_won", "True"), company("audf_region", "Equal", "US"))),
      aud("arm", "Autumn mailing", and(company("audf_arm", "Equal", "treatment"))),
      aud("eu", "Europe", and(company("audf_region", "Equal", "EU"))),
      aud("test", "TEST customers", and(company("audf_cust", "True"))),
      aud("ctl", "Customers - control", and(company("audf_cust", "True"))),
      aud("draft", "Open deals (draft)", and(deal("is_closed", "False"))),
      aud("one", "Trial of one", and(company("org_name", "Equal", "Example 30"))),
      aud("dnc", "Do not contact", and(person("audf_dnc", "True")), "people"),
    ],
    ...over,
  };
}

/** The same client with a type on its deals: of the four that won in the last month, 1 and 3 won new business, 2 renewed and 9 has no type anyone knows. */
export function typedDeals(types: Record<number, string> = { 1: "New Business", 2: "Renewal", 3: "New Business", 9: "Pilot" }): FakeWorkspace {
  const w = messyWorkspace();
  w.fields.deals!.push({ id: "deal_type", name: "Deal Type", dataType: "text" });
  for (const r of w.records.companies) if (types[r.id]) for (const d of r.deals!) d.deal_type = types[r.id];
  return w;
}

export interface FakeClay {
  bin: string;
  edit(change: (w: FakeWorkspace) => void): void;
  /** Every call made to it, as typed. */
  calls(): string[];
}

/** Point GW_CLAY_BIN at `bin`, and run the factory in live mode. */
export function fakeWorkspace(root: string, w: FakeWorkspace = messyWorkspace()): FakeClay {
  const state = join(root, "fake-workspace.json");
  const bin = join(root, "fake-workspace-clay");
  writeFileSync(state, JSON.stringify(w));
  writeFileSync(bin, `#!/bin/sh\n[ "$1" = "--version" ] && { echo ${known.version}; exit 0; }\nexec "${process.execPath}" "${join(import.meta.dir, "fake-workspace-cli.ts")}" "${state}" "$@"\n`);
  chmodSync(bin, 0o755);
  return {
    bin,
    edit(change) {
      const now = JSON.parse(readFileSync(state, "utf8")) as FakeWorkspace;
      const before = new Map(now.audiences.map((a) => [a.id, JSON.stringify(a)]));
      change(now);
      // Clay dates an audience by its last edit, and gw reads one again only when that date moved.
      for (const a of now.audiences) if (before.has(a.id) && before.get(a.id) !== JSON.stringify(a)) a.updatedAt = new Date().toISOString();
      writeFileSync(state, JSON.stringify(now));
    },
    calls: () => (existsSync(`${state}.calls`) ? readFileSync(`${state}.calls`, "utf8").trim().split("\n") : []),
  };
}
