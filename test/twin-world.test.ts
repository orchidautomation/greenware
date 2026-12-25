import { afterEach, beforeEach, expect, test } from "bun:test";
import { ClayTwin } from "../src/clay/twin.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

/** The realistic twin workspace (ORCHID-747), read only through the Clay commands a play has. */

let t: TempFactory;
const workspace = process.env.GW_TWIN_WORKSPACE;
beforeEach(() => {
  t = tempFactory();
  process.env.GW_TWIN_WORKSPACE = "realistic";
});
afterEach(() => {
  t.cleanup();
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
